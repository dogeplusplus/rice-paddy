"""Behavioral tests for typed failures, startup crash reconciliation, and serialized merge queue."""

from __future__ import annotations

import json
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.failures import (
    FAILURE_POLICIES,
    FailureClass,
    classify_verification_failure,
    is_transient_interrupt,
    make_failure_envelope,
)
from rice_paddy.harness import MockHarness
from rice_paddy.merge_queue import MergeJob, SerializedMergeQueue
from rice_paddy.models import (
    CheckResult,
    FactoryState,
    TaskStatus,
    VerificationReport,
)
from rice_paddy.orchestrator import FactoryOrchestrator
from rice_paddy.reconcile import reconcile_startup_state


def _make_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "calc.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a + b\n",
        encoding="utf-8",
    )
    (repo / "mod_a.py").write_text("def a() -> int:\n    return 1\n", encoding="utf-8")
    (repo / "mod_b.py").write_text("def b() -> int:\n    return 2\n", encoding="utf-8")
    (repo / "test_all.py").write_text(
        "from calc import add\nfrom mod_a import a\nfrom mod_b import b\n\n"
        "def test_base():\n    assert add(1, 2) == 3 and a() == 1 and b() == 2\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial commit"], cwd=repo, check=True, capture_output=True)


def test_failure_policies_exhaustive_invariants_and_classification(tmp_path: Path) -> None:
    # Every FailureClass member must have an authoritative policy in FAILURE_POLICIES.
    assert set(FAILURE_POLICIES.keys()) == set(FailureClass)
    for fc, policy in FAILURE_POLICIES.items():
        assert policy.failure_class == fc

    # Transient / env failures always refund attempts and never trip circuit breaker or record pitfalls.
    for fc in (FailureClass.RATE_LIMITED, FailureClass.INTERRUPTED, FailureClass.ENV_SETUP):
        pol = FAILURE_POLICIES[fc]
        assert pol.refund_attempt is True
        assert pol.counts_toward_circuit_breaker is False
        assert pol.record_pitfall_learning is False
        assert pol.max_free_requeues is None
    assert FAILURE_POLICIES[FailureClass.ENV_SETUP].pause_factory is True
    assert FAILURE_POLICIES[FailureClass.RATE_LIMITED].pause_factory is False
    assert FAILURE_POLICIES[FailureClass.INTERRUPTED].pause_factory is False

    # Merge conflicts allow bounded penalty-free requeues and preserve WIP.
    mc = FAILURE_POLICIES[FailureClass.MERGE_CONFLICT]
    assert mc.refund_attempt is True
    assert mc.wip_mode == "always"
    assert mc.max_free_requeues == 2
    assert mc.counts_toward_circuit_breaker is True
    assert mc.record_pitfall_learning is False

    # Code / quality failures burn attempts, count toward circuit breaker, and record pitfall learnings.
    for fc in (
        FailureClass.VERIFICATION_FAILED,
        FailureClass.METRIC_FAILED,
        FailureClass.JUDGE_REJECTED,
    ):
        pol = FAILURE_POLICIES[fc]
        assert pol.refund_attempt is False
        assert pol.counts_toward_circuit_breaker is True
        assert pol.record_pitfall_learning is True
        assert pol.max_free_requeues == 0

    # Infra / budget / unhandled errors count toward breaker without polluting learnings.md.
    for fc in (
        FailureClass.BUDGET_EXCEEDED,
        FailureClass.HARNESS_CRASH,
        FailureClass.UNHANDLED_ERROR,
    ):
        pol = FAILURE_POLICIES[fc]
        assert pol.refund_attempt is False
        assert pol.counts_toward_circuit_breaker is True
        assert pol.record_pitfall_learning is False
        assert pol.max_free_requeues == 0

    # classify_verification_failure routes env errors, harness crashes, and code failures distinctly.
    env_ver = VerificationReport(
        passed=False,
        summary="Deterministic checks failed: `nonexistent_bin` (exit 127)",
        checks=[
            CheckResult(
                command="nonexistent_bin",
                exit_code=127,
                passed=False,
                stdout="",
                stderr="sh: nonexistent_bin: command not found",
                duration_seconds=0.1,
            )
        ],
    )
    ok_impl = SimpleNamespace(ok=True, text="done", raw_stderr="")
    env_envelope = classify_verification_failure(env_ver, ok_impl, ["calc.py"])
    assert env_envelope.failure_class == FailureClass.ENV_SETUP
    assert env_envelope.policy.pause_factory is True

    empty_ver = VerificationReport(
        passed=False,
        summary="No files were modified by the implementer.",
    )
    crash_envelope = classify_verification_failure(empty_ver, ok_impl, [])
    assert crash_envelope.failure_class == FailureClass.HARNESS_CRASH
    assert crash_envelope.policy.record_pitfall_learning is False

    bad_harness = SimpleNamespace(ok=False, text="", raw_stderr="segfault in cli")
    fail_ver = VerificationReport(
        passed=False,
        summary="Deterministic checks failed: `pytest -q` (exit 1)",
    )
    harness_err_envelope = classify_verification_failure(fail_ver, bad_harness, ["calc.py"])
    assert harness_err_envelope.failure_class == FailureClass.HARNESS_CRASH

    code_fail_envelope = classify_verification_failure(fail_ver, ok_impl, ["calc.py"])
    assert code_fail_envelope.failure_class == FailureClass.VERIFICATION_FAILED
    assert code_fail_envelope.policy.record_pitfall_learning is True

    # is_transient_interrupt handles shutting_down, signal exit codes, and interrupted text.
    assert is_transient_interrupt(SimpleNamespace(ok=True), shutting_down=True) is True
    assert is_transient_interrupt(SimpleNamespace(ok=True), shutting_down=False) is False
    assert is_transient_interrupt(SimpleNamespace(ok=False, exit_code=130, text="", raw_stderr="")) is True
    assert is_transient_interrupt(SimpleNamespace(ok=False, exit_code=143, text="", raw_stderr="")) is True
    assert is_transient_interrupt(SimpleNamespace(ok=False, exit_code=-2, text="", raw_stderr="")) is True
    assert (
        is_transient_interrupt(
            SimpleNamespace(ok=False, exit_code=1, text="error: interrupted", raw_stderr="")
        )
        is True
    )
    assert (
        is_transient_interrupt(
            SimpleNamespace(ok=False, exit_code=1, text="assertion failed", raw_stderr="")
        )
        is False
    )

    # Verify orchestrator honors FAILURE_POLICIES for pitfall recording & failure_class event meta.
    repo = tmp_path / "policy_orch_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.max_consecutive_failures = 5
    orch = FactoryOrchestrator(repo, cfg)

    t1 = orch.db.enqueue_task(title="Harness crash task", description="d", acceptance_criteria=[], max_attempts=1)
    t2 = orch.db.enqueue_task(title="Verification fail task", description="d", acceptance_criteria=[], max_attempts=1)
    assert t1 and t2
    c1 = orch.db.claim_next_task()
    c2 = orch.db.claim_next_task()
    assert c1 and c2

    orch._handle_task_failure(
        c1,
        "No files modified",
        envelope=make_failure_envelope(FailureClass.HARNESS_CRASH, "No files modified", stage="verifier"),
    )
    assert "Harness crash task" not in orch.learnings.read_for_prompt()

    orch._handle_task_failure(
        c2,
        "pytest failed on test_all.py",
        envelope=make_failure_envelope(
            FailureClass.VERIFICATION_FAILED, "pytest failed on test_all.py", stage="verifier"
        ),
    )
    assert "Verification fail task" in orch.learnings.read_for_prompt()

    recent = orch.db.recent_events(limit=5)
    failure_classes = {ev["meta"].get("failure_class") for ev in recent if ev["kind"] == "task_failed"}
    assert FailureClass.HARNESS_CRASH.value in failure_classes
    assert FailureClass.VERIFICATION_FAILED.value in failure_classes


def test_reconcile_startup_state_recovers_merge_head_wip_runs_and_tasks_idempotently(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "crash_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    orch = FactoryOrchestrator(repo)

    t_conflict = orch.db.enqueue_task(
        title="Conflicting task",
        description="Modifies calc.py",
        acceptance_criteria=["works"],
        priority=90,
        max_attempts=2,
    )
    t_wip = orch.db.enqueue_task(
        title="WIP task",
        description="Adds wip_work.py",
        acceptance_criteria=["works"],
        priority=80,
        max_attempts=2,
    )
    assert t_conflict and t_wip

    c_conflict = orch.db.claim_next_task()
    c_wip = orch.db.claim_next_task()
    assert c_conflict and c_conflict.id == t_conflict.id and c_conflict.attempts == 1
    assert c_wip and c_wip.id == t_wip.id and c_wip.attempts == 1

    # 1. Create a real worktree with an active MERGE_HEAD conflict.
    wt_conflict = orch.git.create_worktree(c_conflict.id, c_conflict.attempts)
    (wt_conflict.worktree_path / "calc.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a + b + 100\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "calc.py"], cwd=wt_conflict.worktree_path, check=True)
    subprocess.run(
        ["git", "commit", "-m", "branch edit"],
        cwd=wt_conflict.worktree_path,
        check=True,
        capture_output=True,
    )

    # Advance main with a conflicting edit on calc.py, then trigger a real conflict inside wt_conflict.
    (repo / "calc.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a + b + 200\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "main edit"], cwd=repo, check=True, capture_output=True)
    mg = subprocess.run(
        ["git", "merge", "--no-edit", "main"],
        cwd=wt_conflict.worktree_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert mg.returncode != 0
    assert (
        subprocess.run(
            ["git", "rev-parse", "--verify", "MERGE_HEAD"],
            cwd=wt_conflict.worktree_path,
            capture_output=True,
            check=False,
        ).returncode
        == 0
    )

    # 2. Create a second orphaned worktree with uncommitted dirty WIP for an in_progress task.
    wt_wip = orch.git.create_worktree(c_wip.id, c_wip.attempts)
    (wt_wip.worktree_path / "wip_work.py").write_text(
        "SAVED_AFTER_CRASH = True\n",
        encoding="utf-8",
    )

    # 3. Simulate stale unfinished runs and factory_state="running".
    run_conflict = orch.db.create_run(
        task_id=c_conflict.id,
        attempt=c_conflict.attempts,
        branch=wt_conflict.branch,
        worktree_path=str(wt_conflict.worktree_path),
    )
    run_wip = orch.db.create_run(
        task_id=c_wip.id,
        attempt=c_wip.attempts,
        branch=wt_wip.branch,
        worktree_path=str(wt_wip.worktree_path),
    )
    orch.db.set_kv("factory_state", FactoryState.RUNNING.value)
    orch.db.set_kv("active_task_id", c_conflict.id)
    orch.db.set_kv("active_phase", "merge")

    # doctor() must detect stale state read-only without mutating anything.
    doc_before = orch.doctor()
    stale_chk_before = next(c for c in doc_before["checks"] if c["name"] == "stale_state_clean")
    assert stale_chk_before["ok"] is False
    assert wt_conflict.worktree_path.exists()
    assert wt_wip.worktree_path.exists()

    # Run startup crash reconciliation.
    report = reconcile_startup_state(repo, orch.db, orch.git, refresh_docs=True)

    assert report.reset_factory_state is True
    assert orch.db.get_kv("factory_state") == FactoryState.IDLE.value
    assert orch.db.get_kv("active_task_id") == ""
    assert orch.db.get_kv("active_phase") == ""

    assert wt_conflict.worktree_path.name in report.aborted_merge_heads
    assert wt_wip.worktree_path.name in report.saved_wip_worktrees
    assert wt_conflict.worktree_path.name in report.removed_orphan_worktrees
    assert wt_wip.worktree_path.name in report.removed_orphan_worktrees
    assert not wt_conflict.worktree_path.exists()
    assert not wt_wip.worktree_path.exists()
    assert report.pruned_worktrees is True

    # Confirm WIP edits were committed onto the preserved branch before worktree removal.
    wip_blob = subprocess.run(
        ["git", "show", f"{wt_wip.branch}:wip_work.py"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert "SAVED_AFTER_CRASH = True" in wip_blob

    # Stale runs must be closed as interrupted.
    assert report.closed_stale_runs == 2
    for tid, rid in ((c_conflict.id, run_conflict), (c_wip.id, run_wip)):
        runs = orch.db.list_runs_for_task(tid)
        matched = next(r for r in runs if r["id"] == rid)
        assert matched["status"] == "interrupted"
        assert matched["finished_at"] != ""
        assert matched["error"] == "Recovered after unclean shutdown"

    # Both in_progress tasks must be refunded back to queued with attempts == 0.
    assert set(report.recovered_tasks) == {c_conflict.id, c_wip.id}
    for tid in (c_conflict.id, c_wip.id):
        reloaded = orch.db.get_task(tid)
        assert reloaded is not None
        assert reloaded.status == TaskStatus.QUEUED
        assert reloaded.attempts == 0

    # Structured reconcile event logged with full metadata.
    reconcile_events = [ev for ev in orch.db.recent_events(limit=20) if ev["kind"] == "reconcile"]
    assert len(reconcile_events) == 1
    meta = reconcile_events[0]["meta"]
    assert meta["closed_stale_runs"] == 2
    assert set(meta["recovered_tasks"]) == {c_conflict.id, c_wip.id}
    assert wt_conflict.worktree_path.name in meta["aborted_merge_heads"]
    assert wt_wip.worktree_path.name in meta["saved_wip_worktrees"]

    # doctor() now reports stale_state_clean == True.
    doc_after = orch.doctor()
    stale_chk_after = next(c for c in doc_after["checks"] if c["name"] == "stale_state_clean")
    assert stale_chk_after["ok"] is True

    # Running reconcile_startup_state a second time is a clean no-op (idempotent).
    report2 = reconcile_startup_state(repo, orch.db, orch.git, refresh_docs=False)
    assert report2.total_actions() == 0
    reconcile_events_after = [ev for ev in orch.db.recent_events(limit=20) if ev["kind"] == "reconcile"]
    assert len(reconcile_events_after) == 1


def _dummy_merge_job(label: str) -> MergeJob:
    return MergeJob(
        task=SimpleNamespace(id=label),  # type: ignore[arg-type]
        wt=SimpleNamespace(),  # type: ignore[arg-type]
        run_id=f"run-{label}",
        commit_msg=f"msg {label}",
        impl_cfg=SimpleNamespace(),  # type: ignore[arg-type]
        files_changed=[],
        diff_lines=0,
        prod_diff_lines=0,
        ver=SimpleNamespace(),  # type: ignore[arg-type]
        ver_dict={},
        verdict=SimpleNamespace(),  # type: ignore[arg-type]
        judge_dict={},
        browser_eval=None,
        metric_eval=None,
        metric_kv_key="",
        baseline_tests=None,
        combined_contract_checks=[],
    )


def test_serialized_merge_queue_executes_serially_nonblocking_and_drains_on_close() -> None:
    state_lock = threading.Lock()
    active = 0
    max_active = 0
    intervals: list[tuple[str, float, float]] = []
    worker_threads: set[int] = set()
    release_first = threading.Event()
    first_started = threading.Event()

    def process_job(job: MergeJob) -> dict[str, Any]:
        nonlocal active, max_active
        start = time.monotonic()
        with state_lock:
            active += 1
            max_active = max(max_active, active)
            worker_threads.add(threading.get_ident())
        if job.task.id == "job-0":
            first_started.set()
            release_first.wait(timeout=5)
        else:
            time.sleep(0.02)
        end = time.monotonic()
        with state_lock:
            active -= 1
            intervals.append((job.task.id, start, end))
        return {"action": "merged", "task_id": job.task.id}

    mq = SerializedMergeQueue(process_job)
    # Submit job-0 first and wait until the worker thread is actively blocked inside it;
    # subsequent submit() calls from parallel threads MUST return immediately without blocking.
    f0 = mq.submit(_dummy_merge_job("job-0"))
    assert first_started.wait(timeout=5)
    submit_barrier = threading.Barrier(2, timeout=5)

    def _submit_one(idx: int):
        submit_barrier.wait()
        return mq.submit(_dummy_merge_job(f"job-{idx}"))

    with ThreadPoolExecutor(max_workers=2) as pool:
        other_futs = list(pool.map(_submit_one, (1, 2)))
    futs = [f0, *other_futs]
    # All 3 futures are already returned while job-0 is still gated on release_first!
    assert not f0.done()
    assert mq.pending_count() >= 2
    release_first.set()

    outcomes = [f.result(timeout=5) for f in futs]
    assert {o["task_id"] for o in outcomes} == {"job-0", "job-1", "job-2"}
    assert max_active == 1
    assert len(worker_threads) == 1
    assert mq.pending_count() == 0

    # Verify zero temporal overlap between any two processed jobs.
    ordered = sorted(intervals, key=lambda item: item[1])
    for prev, nxt in zip(ordered, ordered[1:]):
        assert prev[2] <= nxt[1] + 1e-6

    # Submit 2 more jobs and immediately call close(wait=True): both must drain completely.
    drain_f1 = mq.submit(_dummy_merge_job("drain-1"))
    drain_f2 = mq.submit(_dummy_merge_job("drain-2"))
    mq.close(wait=True)
    assert drain_f1.done() and drain_f1.result()["task_id"] == "drain-1"
    assert drain_f2.done() and drain_f2.result()["task_id"] == "drain-2"
    assert mq.pending_count() == 0
    assert mq.is_closed is True

    # close() is idempotent, and submit() after close() raises RuntimeError.
    mq.close(wait=True)
    with pytest.raises(RuntimeError):
        mq.submit(_dummy_merge_job("after-close"))


def test_parallel_orchestrator_run_once_merges_two_concurrent_tasks_via_merge_queue(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "parallel_mq_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.parallel_workers = 2
    cfg.team.implementer.model = "impl-mq"
    cfg.team.judge.model = "judge-mq"
    cfg.team.fast_path_judge_max_diff_lines = 0
    cfg.merge.strategy = "auto"

    orch = FactoryOrchestrator(repo, cfg)
    t1 = orch.db.enqueue_task(
        title="Add a_plus to mod_a",
        description="Add a_plus() returning 11 to mod_a.py",
        acceptance_criteria=["a_plus() == 11"],
        scope_files=["mod_a.py"],
        priority=95,
        max_attempts=1,
    )
    t2 = orch.db.enqueue_task(
        title="Add b_plus to mod_b",
        description="Add b_plus() returning 22 to mod_b.py",
        acceptance_criteria=["b_plus() == 22"],
        scope_files=["mod_b.py"],
        priority=90,
        max_attempts=1,
    )
    assert t1 and t2

    # Barrier proves both workers genuinely run Phase A concurrently before handing off to merge_queue.
    impl_barrier = threading.Barrier(2, timeout=10)
    MockHarness.clear_handlers()

    def impl_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        impl_barrier.wait()
        if "mod_a" in prompt:
            (cwd / "mod_a.py").write_text(
                "def a() -> int:\n    return 1\n\ndef a_plus() -> int:\n    return 11\n",
                encoding="utf-8",
            )
            (cwd / "test_mod_a.py").write_text(
                "from mod_a import a_plus\n\ndef test_a_plus():\n    assert a_plus() == 11\n",
                encoding="utf-8",
            )
        else:
            (cwd / "mod_b.py").write_text(
                "def b() -> int:\n    return 2\n\ndef b_plus() -> int:\n    return 22\n",
                encoding="utf-8",
            )
            (cwd / "test_mod_b.py").write_text(
                "from mod_b import b_plus\n\ndef test_b_plus():\n    assert b_plus() == 22\n",
                encoding="utf-8",
            )
        return "Implemented cleanly.", 0

    def judge_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        return (
            json.dumps(
                {
                    "verdict": "APPROVE",
                    "summary": "Clean isolated change.",
                    "issues": [],
                    "confidence": 0.96,
                }
            ),
            0,
        )

    MockHarness.register_handler("impl-mq", impl_handler)
    MockHarness.register_handler("judge-mq", judge_handler)
    try:
        res = orch.run_once()
        assert res["action"] == "parallel_batch"
        assert res["workers"] == 2
        by_id = {r["task_id"]: r["action"] for r in res["results"]}
        assert by_id == {t1.id: "merged", t2.id: "merged"}
        assert orch.merge_queue.pending_count() == 0

        # Both changes landed cleanly on main without clobbering each other.
        assert "def a_plus" in (repo / "mod_a.py").read_text(encoding="utf-8")
        assert "def b_plus" in (repo / "mod_b.py").read_text(encoding="utf-8")
        assert (repo / "test_mod_a.py").exists()
        assert (repo / "test_mod_b.py").exists()
        assert orch.git.is_clean()

        # Verify pytest passes on merged main and baseline ratchet advanced from 1 to 3.
        py_res = subprocess.run(["pytest", "-q"], cwd=repo, capture_output=True, text=True, check=False)
        assert py_res.returncode == 0
        assert orch.db.get_kv("baseline_test_count") == "3"

        # Daemon exit cleanly closes the merge queue, and a subsequent standalone run_once()
        # lazily reopens and closes it without raising or leaking worker threads.
        orch.run_daemon(max_cycles=1)
        assert orch.merge_queue.is_closed is True
        idle_res = orch.run_once()
        assert idle_res["action"] == "idle"
        assert orch.merge_queue.is_closed is True
    finally:
        MockHarness.clear_handlers()
        orch.merge_queue.close(wait=True)


def test_reconcile_skips_when_orchestrator_lock_is_held_and_ignores_non_git_subdirs(
    tmp_path: Path,
) -> None:
    import fcntl
    from rice_paddy.config import paddy_dir

    repo = tmp_path / "lock_and_corrupt_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    orch = FactoryOrchestrator(repo, cfg)

    # 1. Create an active in_progress task + worktree while holding orchestrator.lock
    t = orch.db.enqueue_task(
        title="Active task",
        description="Running in another orchestrator",
        acceptance_criteria=["ok"],
        scope_files=["mod_a.py"],
        priority=80,
    )
    assert t is not None
    claimed = orch.db.claim_next_task()
    assert claimed is not None
    wt = orch.git.create_worktree(claimed.id, claimed.attempts)

    lock_path = paddy_dir(repo) / "orchestrator.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            # While another orchestrator holds the lock, reconcile() MUST skip without touching live state!
            skipped = orch.reconcile(refresh_docs=False)
            assert skipped.total_actions() == 0
            assert wt.worktree_path.is_dir()
            still_running = orch.db.get_task(claimed.id)
            assert still_running is not None and still_running.status == TaskStatus.IN_PROGRESS
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    # 2. Create a corrupt non-worktree directory under `.factory/worktrees` without `.git`
    # AND an uncommitted edit on the main repo; reconcile MUST NOT mutate parent repo's working tree or HEAD!
    corrupt_dir = repo / ".factory" / "worktrees" / f"{claimed.id}-a1"
    corrupt_dir.mkdir(parents=True, exist_ok=True)
    (corrupt_dir / "junk.txt").write_text("stray\n", encoding="utf-8")
    (repo / "mod_a.py").write_text("def a() -> int:\n    return 999\n", encoding="utf-8")
    head_before = orch.git.head_sha("main")

    report = orch.reconcile(refresh_docs=False)
    assert claimed.id in report.recovered_tasks
    assert not corrupt_dir.exists()
    assert orch.git.head_sha("main") == head_before
    # Uncommitted parent repo edit must be untouched (no accidental `git reset --hard` or commit on main!).
    assert "return 999" in (repo / "mod_a.py").read_text(encoding="utf-8")


def test_pause_cancels_running_harness_subprocess_and_halts_between_phases(
    tmp_path: Path,
) -> None:
    import sys
    from rice_paddy.config import RoleHarnessConfig
    from rice_paddy.harness import HarnessAdapter

    # 1. Cancellable harness terminates a live subprocess promptly when cancel_event fires
    class _SleepHarness(HarnessAdapter):
        name = "sleep_test"

        def build_command(self, *, prompt: str, system_prompt: str, cwd: Path, read_only: bool) -> list[str]:
            return [sys.executable, "-c", "import time; time.sleep(30)"]

    cancel_ev = threading.Event()
    h = _SleepHarness(RoleHarnessConfig(harness="mock", timeout_seconds=30), cancel_event=cancel_ev)
    timer = threading.Timer(0.35, cancel_ev.set)
    timer.start()
    t0 = time.monotonic()
    try:
        res = h.invoke(prompt="hi", system_prompt="sys", cwd=tmp_path, read_only=True)
    finally:
        timer.cancel()
    elapsed = time.monotonic() - t0
    assert res.ok is False
    assert res.exit_code == -15
    assert "Interrupted" in res.raw_stderr
    assert elapsed < 3.0

    # 2. Setting factory_state='paused' while Implementer runs halts BEFORE Verifier/Judge/Merge,
    # saves WIP, and requeues without burning an attempt!
    repo = tmp_path / "pause_halt_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-pause"
    cfg.team.judge.model = "judge-pause"
    cfg.merge.strategy = "auto"

    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Task paused mid-flight",
        description="Add c() to mod_a.py",
        acceptance_criteria=["c() works"],
        scope_files=["mod_a.py"],
        priority=90,
        max_attempts=2,
    )
    assert task is not None

    judge_called = False
    MockHarness.clear_handlers()

    def impl_that_gets_paused(prompt: str, sys_prompt: str, cwd: Path, ro: bool) -> tuple[str, int]:
        (cwd / "mod_a.py").write_text("def a() -> int:\n    return 1\n\ndef c() -> int:\n    return 3\n", encoding="utf-8")
        # Simulate user clicking Pause while Implementer is finishing!
        orch.db.set_kv("factory_state", FactoryState.PAUSED.value)
        orch.request_stop()
        return "done", 0

    def judge_must_not_run(prompt: str, sys_prompt: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal judge_called
        judge_called = True
        return '{"verdict": "APPROVE", "summary": "ok", "issues": [], "confidence": 0.99}', 0

    MockHarness.register_handler("impl-pause", impl_that_gets_paused)
    MockHarness.register_handler("judge-pause", judge_must_not_run)
    try:
        out = orch.run_once()
        assert out["action"] == "interrupted"
        assert judge_called is False
        updated = orch.db.get_task(task.id)
        assert updated is not None
        assert updated.status == TaskStatus.QUEUED
        assert updated.attempts == 0
        # Must NOT have merged onto main while paused!
        assert "def c" not in (repo / "mod_a.py").read_text(encoding="utf-8")
    finally:
        MockHarness.clear_handlers()
