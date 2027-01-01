"""Tests for host RAM/CPU telemetry, memory auto-throttle, coalesced notifier, and attention queue."""

from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path
from urllib.request import urlopen

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.dashboard import make_dashboard_server
from rice_paddy.db import FactoryDB
from rice_paddy.notifier import (
    AlertUrgency,
    CoalescedNotifier,
    PendingAlert,
    resolve_alert_sound,
    summarize_burst,
)
from rice_paddy.system_telemetry import HostTelemetry, sample_host_telemetry


def test_host_telemetry_returns_valid_absolute_bounds() -> None:
    snap = sample_host_telemetry(cache_ttl_seconds=0)
    assert snap.available is True
    assert 0.0 <= snap.ram_pct <= 100.0
    assert snap.ram_total_gb > 0.0
    assert 0.0 <= snap.cpu_pct <= 100.0
    assert snap.cpu_cores >= 1
    assert snap.memory_pressure in {"normal", "elevated", "high"}

    # Lowering threshold below current RAM must flip pressure to high & throttle workers
    strict = sample_host_telemetry(ram_throttle_pct=1.0, cache_ttl_seconds=0)
    assert strict.memory_pressure == "high"
    assert strict.should_throttle_workers is True


def test_coalesced_notifier_merges_bursts_by_urgency_and_respects_sound_gap(tmp_path: Path) -> None:
    # 1. Urgency ordering & burst summarization
    urg, title, detail = summarize_burst(
        [
            PendingAlert(AlertUrgency.MILESTONE, "milestone", "M1 Done", "All done", project="demo"),
            PendingAlert(AlertUrgency.REVIEW, "review", "PR Ready", "PR #4", project="demo"),
            PendingAlert(AlertUrgency.BLOCKED, "question", "Question", "Pick schema?", project="demo"),
        ]
    )
    assert urg == AlertUrgency.BLOCKED
    assert "1 need input" in title
    assert "1 PR ready" in title
    assert "Pick schema?" in detail

    # 2. Custom sound file lookup
    sounds = tmp_path / "sounds"
    sounds.mkdir()
    custom = sounds / "blocked.wav"
    custom.write_bytes(b"RIFF")
    assert resolve_alert_sound(AlertUrgency.BLOCKED, sounds_dir=sounds) == custom

    # 3. Burst coalescing + sound cooldown
    delivered: list[tuple[AlertUrgency, str, str, bool]] = []
    done_ev = threading.Event()

    def _fake_deliver(u: AlertUrgency, t: str, b: str, *, play_sound: bool = True) -> None:
        delivered.append((u, t, b, play_sound))
        if len(delivered) >= 2:
            done_ev.set()

    n = CoalescedNotifier(burst_window_seconds=0.06, sound_gap_seconds=5.0, deliver_fn=_fake_deliver)
    try:
        # Three rapid events within burst window collapse into ONE delivery with play_sound=True
        n.submit(PendingAlert(AlertUrgency.REVIEW, "review", "PR #1", "First", project="demo"))
        n.submit(PendingAlert(AlertUrgency.REVIEW, "review", "PR #2", "Second", project="demo"))
        n.submit(PendingAlert(AlertUrgency.BLOCKED, "question", "Need input", "Third", project="demo"))
        time.sleep(0.14)
        assert len(delivered) == 1
        assert delivered[0][0] == AlertUrgency.BLOCKED
        assert delivered[0][3] is True

        # Second burst within sound_gap_seconds delivers banner but suppresses overlapping chime
        n.submit(PendingAlert(AlertUrgency.REVIEW, "review", "PR #3", "Fourth", project="demo"))
        assert done_ev.wait(timeout=1.0)
        assert len(delivered) == 2
        assert delivered[1][3] is False
    finally:
        n.stop()


def test_status_api_exposes_host_telemetry_and_ordered_attention_queue(tmp_path: Path) -> None:
    repo = tmp_path / "attn_repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "t@local"], cwd=repo, check=True)
    (repo / "README.md").write_text("# Demo\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
    init_repo_config(repo, harness="mock", commands=[])

    db = FactoryDB(repo / ".rice-paddy" / "state.db")
    t_fail = db.enqueue_task(title="Failed task", description="desc", acceptance_criteria=["ok"], priority=50, max_attempts=1)
    db.claim_next_task()
    db.mark_task_retry_or_fail(t_fail.id, "boom")
    t_rev = db.enqueue_task(title="Review PR task", description="desc", acceptance_criteria=["ok"], priority=60)
    db.mark_task_awaiting_review(t_rev.id, "https://github.com/org/repo/pull/9")
    t_q = db.enqueue_task(title="Question task", description="desc", acceptance_criteria=["ok"], priority=70)
    db.mark_task_awaiting_answer(t_q.id, "Use SQLite or Postgres?")

    srv = make_dashboard_server(repo, host="127.0.0.1", port=0)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        port = srv.server_address[1]
        with urlopen(f"http://127.0.0.1:{port}/api/status", timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        ht = data["host_telemetry"]
        assert ht["available"] is True
        assert 0.0 <= ht["ram_pct"] <= 100.0

        attn = data["attention"]
        assert attn["count"] == 3
        assert attn["highest"] == "blocked"
        assert [it["task_id"] for it in attn["items"]] == [t_q.id, t_rev.id, t_fail.id]

        # Manually marking a GitHub PR review complete transitions it straight to merged
        from urllib.request import Request

        req = Request(
            f"http://127.0.0.1:{port}/api/tasks/{t_rev.id}/complete-review",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(req, timeout=5) as resp2:
            res2 = json.loads(resp2.read().decode("utf-8"))
        assert res2["ok"] is True
        assert db.get_task(t_rev.id).status.value == "merged"
    finally:
        srv.shutdown()
        srv.server_close()


def test_orchestrator_throttles_parallel_workers_under_high_ram(tmp_path: Path, monkeypatch) -> None:
    from rice_paddy.orchestrator import FactoryOrchestrator

    repo = tmp_path / "ram_repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "t@local"], cwd=repo, check=True)
    (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
    subprocess.run(["git", "add", "app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
    init_repo_config(repo, harness="mock", commands=[])
    cfg = load_config(repo)
    cfg.team.parallel_workers = 3
    cfg.team.min_backlog = 0

    monkeypatch.setattr(
        "rice_paddy.orchestrator.sample_host_telemetry",
        lambda: HostTelemetry(
            ram_pct=91.5,
            ram_used_gb=58.5,
            ram_total_gb=64.0,
            cpu_pct=42.0,
            cpu_cores=16,
            memory_pressure="high",
            should_throttle_workers=True,
            available=True,
        ),
    )

    orch = FactoryOrchestrator(repo, cfg)
    res = orch.run_once()
    assert res["action"] == "idle"
    evs = orch.db.recent_events(limit=5)
    assert any(e["kind"] == "memory_pressure" for e in evs)
