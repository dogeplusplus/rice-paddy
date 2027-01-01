"""Tests for graceful interrupt recovery and refactor-friendly production diff counting."""

from __future__ import annotations

import subprocess
from pathlib import Path

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.git_ops import GitWorktreeManager
from rice_paddy.harness import MockHarness
from rice_paddy.models import TaskStatus
from rice_paddy.orchestrator import FactoryOrchestrator


def _make_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    big_lines = "\n".join(f"def fn_{i}():\n    return {i}\n" for i in range(60))
    (repo / "monolith.py").write_text(big_lines + "\n", encoding="utf-8")
    (repo / "test_mono.py").write_text(
        "from monolith import fn_0\n\ndef test_fn0():\n    assert fn_0() == 0\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)


def test_interrupted_implementer_and_judge_requeue_without_penalty(tmp_path: Path) -> None:
    repo = tmp_path / "int_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.max_consecutive_failures = 1
    cfg.team.implementer.model = "impl-int"
    cfg.team.judge.model = "judge-int"

    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Add helper",
        description="Add helper.py",
        acceptance_criteria=["helper exists"],
        priority=90,
        max_attempts=1,
    )
    assert task is not None

    MockHarness.clear_handlers()
    # 1. Implementer gets interrupted (e.g. Ctrl+C) -> must NOT fail or trip circuit breaker!
    MockHarness.register_handler(
        "impl-int",
        lambda p, s, cwd, ro: ('{"status":"ERROR","error":"interrupted"}', 130),
    )
    try:
        res = orch.run_once()
        assert res["action"] == "interrupted"
        reloaded = orch.db.get_task(task.id)
        assert reloaded is not None
        assert reloaded.status == TaskStatus.QUEUED
        assert reloaded.attempts == 0  # refunded!
        assert orch.db.get_kv("consecutive_failures", "0") == "0"
        assert orch.db.get_kv("factory_state", "idle") == "idle"

        # 2. Implementer succeeds, then Blind Judge gets interrupted -> WIP saved, re-queued without penalty!
        def impl_ok(p: str, s: str, cwd: Path, ro: bool) -> tuple[str, int]:
            (cwd / "helper.py").write_text("def h():\n    return 1\n", encoding="utf-8")
            return "done", 0

        MockHarness.register_handler("impl-int", impl_ok)
        MockHarness.register_handler("judge-int", lambda p, s, cwd, ro: ("error: interrupted", 1))
        res2 = orch.run_once()
        assert res2["action"] == "interrupted"
        reloaded2 = orch.db.get_task(task.id)
        assert reloaded2 is not None
        assert reloaded2.status == TaskStatus.QUEUED
        assert reloaded2.attempts == 0
        assert orch.db.get_kv("consecutive_failures", "0") == "0"
    finally:
        MockHarness.clear_handlers()


def test_recover_stale_state_refunds_attempt(tmp_path: Path) -> None:
    repo = tmp_path / "rec_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    orch = FactoryOrchestrator(repo)
    t = orch.db.enqueue_task(title="Stuck task", description="desc", acceptance_criteria=[], max_attempts=2)
    assert t is not None
    claimed = orch.db.claim_next_task()
    assert claimed is not None and claimed.attempts == 1
    orch.db.set_kv("factory_state", "running")

    recovered = orch.recover_stale_state()
    assert recovered == 1
    assert orch.db.get_kv("factory_state") == "idle"
    after = orch.db.get_task(t.id)
    assert after is not None
    assert after.status == TaskStatus.QUEUED
    assert after.attempts == 0


def test_count_prod_diff_lines_does_not_double_count_refactor_moves(tmp_path: Path) -> None:
    repo = tmp_path / "ref_repo"
    _make_repo(repo)
    git = GitWorktreeManager(repo, "main")
    wt = git.create_worktree("task-ref", 1)
    try:
        # Move half of monolith.py (90 lines) into extracted.py: +91 / -90 -> max is 91, not 181!
        orig_lines = (wt.worktree_path / "monolith.py").read_text(encoding="utf-8").splitlines()
        keep = orig_lines[:90]
        moved = orig_lines[90:]
        (wt.worktree_path / "monolith.py").write_text("\n".join(keep) + "\n", encoding="utf-8")
        (wt.worktree_path / "extracted.py").write_text("\n".join(moved) + "\n", encoding="utf-8")
        _, total_diff, _ = git.stage_all_and_inspect(wt)
        prod_diff = git.count_prod_diff_lines(wt)
        assert total_diff >= 175
        assert prod_diff <= 95
    finally:
        git.cleanup_worktree(wt, delete_branch=True)


def test_human_retry_resets_per_task_token_budget_and_dismiss_clears_compost(tmp_path: Path) -> None:
    repo = tmp_path / "b_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.budget.max_tokens_per_task = 1000
    orch = FactoryOrchestrator(repo, cfg)
    t = orch.db.enqueue_task(title="Big feature", description="desc", acceptance_criteria=[], max_attempts=1)
    assert t is not None

    # Simulate task exceeding per-task token budget
    orch.db.record_usage(
        task_id=t.id,
        role="implementer",
        harness="mock",
        model="m",
        input_tokens=900,
        output_tokens=300,
        cached_tokens=0,
        cost_usd=0.0,
        estimated=False,
        duration_seconds=1.0,
        ok=True,
        rate_limited=False,
    )
    assert orch.budget.task_over_budget(t.id) is True

    # Human retry resets per-task token budget watermark while preserving global window spend!
    orch.db.requeue_task_with_feedback(t.id, "Try again cleanly")
    assert orch.budget.task_over_budget(t.id) is False
    assert orch.budget.snapshot().window_tokens_used >= 1200

    # Dismissing / clearing Compost archives failed tasks out of active buckets
    orch.db.mark_task_retry_or_fail(t.id, "old failure")
    assert orch.db.dismiss_task(t.id).status == TaskStatus.CANCELLED
    t2 = orch.db.enqueue_task(title="Other old failure", description="d", acceptance_criteria=[], max_attempts=1)
    assert t2 is not None
    orch.db.claim_next_task()
    orch.db.mark_task_retry_or_fail(t2.id, "failed")
    assert orch.db.clear_failed_tasks() == 1
    assert orch.db.get_task(t2.id).status == TaskStatus.CANCELLED


def test_wip_retry_merges_advanced_main_so_diff_only_counts_own_files(tmp_path: Path) -> None:
    repo = tmp_path / "wip_adv_repo"
    _make_repo(repo)
    git = GitWorktreeManager(repo, "main")

    # Attempt 1 edits 1 file and saves WIP
    wt1 = git.create_worktree("task-wip", 1)
    (wt1.worktree_path / "my_feature.py").write_text("x = 1\n", encoding="utf-8")
    git.save_wip_and_cleanup(wt1)

    # Another task merges 5 unrelated files into main before Attempt 2!
    for i in range(5):
        (repo / f"other_{i}.py").write_text(f"v = {i}\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "other task merged"], cwd=repo, check=True, capture_output=True)

    # Attempt 2 resumes WIP cleanly merged with new main -> diff ONLY counts my_feature.py (1 file, not 6)!
    wt2 = git.create_worktree("task-wip", 2)
    try:
        files, _, _ = git.stage_all_and_inspect(wt2)
        assert files == ["my_feature.py"]
        assert (wt2.worktree_path / "other_0.py").exists()
    finally:
        git.cleanup_worktree(wt2, delete_branch=True)
