"""Tests for SQLite state store and rolling-window budget manager."""

from __future__ import annotations

from pathlib import Path

from rice_paddy.budget import BudgetManager
from rice_paddy.config import BudgetConfig
from rice_paddy.db import FactoryDB
from rice_paddy.models import HarnessUsage, TaskStatus


def test_task_lifecycle_and_deduplication(tmp_path: Path) -> None:
    db = FactoryDB(tmp_path / "state.db")

    t1 = db.enqueue_task(
        title="Add input validation",
        description="Validate empty strings",
        acceptance_criteria=["Raises ValueError on empty input"],
        priority=80,
        max_attempts=2,
    )
    assert t1 is not None

    # Deduplication catches normalized duplicate titles
    dup = db.enqueue_task(
        title="  add   INPUT validation ",
        description="Duplicate",
        acceptance_criteria=["x"],
        deduplicate=True,
    )
    assert dup is None

    claimed = db.claim_next_task()
    assert claimed is not None
    assert claimed.id == t1.id
    assert claimed.status == TaskStatus.IN_PROGRESS
    assert claimed.attempts == 1

    # First failure re-queues because attempts (1) < max_attempts (2)
    st1 = db.mark_task_retry_or_fail(t1.id, "pytest failed")
    assert st1 == TaskStatus.QUEUED

    claimed2 = db.claim_next_task()
    assert claimed2 is not None
    assert claimed2.attempts == 2

    # Second failure permanently fails the task
    st2 = db.mark_task_retry_or_fail(t1.id, "pytest still failed")
    assert st2 == TaskStatus.FAILED


def test_budget_rolling_window_soft_throttle_and_hard_cap(tmp_path: Path) -> None:
    db = FactoryDB(tmp_path / "state.db")
    cfg = BudgetConfig(
        window_hours=5.0,
        max_tokens_per_window=10_000,
        max_requests_per_window=10,
        max_tokens_per_task=4_000,
        max_usd_per_day=5.0,
        soft_throttle_ratio=0.80,
        cooldown_seconds_on_rate_limit=120,
    )
    bm = BudgetManager(db, cfg)

    snap0 = bm.snapshot()
    assert not snap0.throttled
    assert not snap0.exhausted

    # Record 8,500 tokens -> enters soft throttle (>= 80%)
    bm.record_call(
        task_id="task-1",
        role="implementer",
        harness="pi",
        model="m",
        usage=HarnessUsage(input_tokens=6000, output_tokens=2500, cost_usd=0.2),
        duration_seconds=3.0,
        ok=True,
        rate_limited=False,
    )
    snap1 = bm.snapshot()
    assert snap1.throttled
    assert not snap1.exhausted
    assert bm.task_over_budget("task-1")

    # Record another 2,000 tokens -> hits hard cap
    bm.record_call(
        task_id="task-2",
        role="judge",
        harness="claude",
        model="m",
        usage=HarnessUsage(input_tokens=1500, output_tokens=500, cost_usd=0.05),
        duration_seconds=1.2,
        ok=True,
        rate_limited=False,
    )
    snap2 = bm.snapshot()
    assert snap2.exhausted
    assert "token quota reached" in snap2.reason.lower()


def test_rate_limit_triggers_cooldown(tmp_path: Path) -> None:
    db = FactoryDB(tmp_path / "state.db")
    bm = BudgetManager(db, BudgetConfig(cooldown_seconds_on_rate_limit=60))

    bm.record_call(
        task_id="task-1",
        role="implementer",
        harness="pi",
        model="",
        usage=HarnessUsage(input_tokens=100, output_tokens=10),
        duration_seconds=0.5,
        ok=False,
        rate_limited=True,
    )
    snap = bm.snapshot()
    assert snap.exhausted
    assert snap.resume_at != ""
    assert "cooldown" in snap.reason.lower()

    bm.clear_cooldown()
    assert not bm.snapshot().exhausted
