"""Tests for tiered merge gates, holdout contract checks, curated learnings, adaptive routing, and macOS sandbox."""

from __future__ import annotations

import json
import platform
import subprocess
from pathlib import Path

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.harness import MockHarness
from rice_paddy.models import TaskStatus
from rice_paddy.orchestrator import FactoryOrchestrator
from rice_paddy.sandbox import wrap_command_with_sandbox


def _make_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "auth.py").write_text("def check_token(t: str) -> bool:\n    return bool(t)\n", encoding="utf-8")
    (repo / "test_auth.py").write_text(
        "from auth import check_token\n\ndef test_ok():\n    assert check_token('abc')\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)


def test_tiered_merge_holds_sensitive_paths_and_records_learnings(tmp_path: Path) -> None:
    repo = tmp_path / "sec_repo"
    _make_repo(repo)

    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-sec"
    cfg.team.judge.model = "judge-sec"
    cfg.merge.strategy = "tiered"
    cfg.merge.open_github_pr = False

    orch = FactoryOrchestrator(repo, cfg)
    orch.db.enqueue_task(
        title="Harden auth token check",
        description="Reject whitespace-only tokens in auth.py",
        acceptance_criteria=["Whitespace-only tokens return False"],
        contract_checks=["python3 -c \"from auth import check_token; assert not check_token('   ')\""],
        priority=90,
        max_attempts=1,
    )

    MockHarness.clear_handlers()

    def impl_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        (cwd / "auth.py").write_text(
            "def check_token(t: str) -> bool:\n    return bool(t and t.strip())\n",
            encoding="utf-8",
        )
        return "Hardened auth.py", 0

    def judge_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        return (
            json.dumps(
                {
                    "verdict": "APPROVE",
                    "summary": "Whitespace tokens now rejected cleanly.",
                    "issues": [],
                    "confidence": 0.95,
                }
            ),
            0,
        )

    MockHarness.register_handler("impl-sec", impl_h)
    MockHarness.register_handler("judge-sec", judge_h)
    try:
        res = orch.run_once()
        # Because auth.py matches pr_required_paths ("**/auth*"), tiered policy holds it for review!
        assert res["action"] == "awaiting_review"
        assert res["review_ref"].startswith("branch:factory/")
        # Main branch is untouched until human merges the reviewed branch
        assert "t.strip()" not in (repo / "auth.py").read_text(encoding="utf-8")
        # Learnings store recorded the event with zero extra LLM calls
        learnings = orch.learnings.read_for_prompt()
        assert "Harden auth token check" in learnings
    finally:
        MockHarness.clear_handlers()


def test_holdout_contract_check_blocks_weak_implementation(tmp_path: Path) -> None:
    repo = tmp_path / "contract_repo"
    _make_repo(repo)

    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-weak"
    cfg.team.max_attempts_per_task = 1

    orch = FactoryOrchestrator(repo, cfg)
    orch.db.enqueue_task(
        title="Reject whitespace tokens",
        description="Make check_token reject whitespace",
        acceptance_criteria=["Whitespace returns False"],
        contract_checks=["python3 -c \"from auth import check_token; assert not check_token('   ')\""],
        priority=90,
        max_attempts=1,
    )

    MockHarness.clear_handlers()

    def impl_weak(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        # Only adds a comment — baseline pytest still passes, but holdout contract check MUST fail!
        (cwd / "auth.py").write_text(
            "# comment\ndef check_token(t: str) -> bool:\n    return bool(t)\n",
            encoding="utf-8",
        )
        return "Done", 0

    MockHarness.register_handler("impl-weak", impl_weak)
    try:
        res = orch.run_once()
        assert res["action"] == TaskStatus.FAILED.value
        assert "deterministic checks failed" in res["detail"].lower()
        assert "pitfall" in orch.learnings.read_for_prompt()
    finally:
        MockHarness.clear_handlers()


def test_adaptive_economy_model_routing(tmp_path: Path) -> None:
    repo = tmp_path / "route_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.implementer.model = "frontier-model"
    cfg.team.implementer.economy_model = "fast-cheap-model"
    cfg.team.implementer.thinking = "high"

    orch = FactoryOrchestrator(repo, cfg)
    eff_normal = orch._effective_role_cfg(cfg.team.implementer, throttled=False, attempt=1)
    assert eff_normal.model == "frontier-model"

    eff_throttled_1 = orch._effective_role_cfg(cfg.team.implementer, throttled=True, attempt=1)
    assert eff_throttled_1.model == "fast-cheap-model"
    assert eff_throttled_1.thinking == "low"

    # Attempt 2 retry escalates back to frontier model even when throttled
    eff_throttled_2 = orch._effective_role_cfg(cfg.team.implementer, throttled=True, attempt=2)
    assert eff_throttled_2.model == "frontier-model"


def test_macos_sandbox_blocks_writes_outside_worktree(tmp_path: Path) -> None:
    if platform.system() != "Darwin":
        return
    wt = tmp_path / "worktree"
    outside = tmp_path / "outside"
    wt.mkdir()
    outside.mkdir()

    allowed_file = wt / "ok.txt"
    blocked_file = outside / "nope.txt"

    cmd_ok = wrap_command_with_sandbox(
        ["/bin/sh", "-c", f"echo hi > '{allowed_file}'"],
        worktree_path=wt,
        enabled=True,
    )
    res_ok = subprocess.run(cmd_ok, capture_output=True, text=True, check=False)
    assert res_ok.returncode == 0
    assert allowed_file.read_text(encoding="utf-8").strip() == "hi"

    cmd_blocked = wrap_command_with_sandbox(
        ["/bin/sh", "-c", f"echo hack > '{blocked_file}'"],
        worktree_path=wt,
        enabled=True,
    )
    res_blocked = subprocess.run(cmd_blocked, capture_output=True, text=True, check=False)
    assert res_blocked.returncode != 0
    assert not blocked_file.exists()


def test_supervisor_intake_turns_rough_input_into_tasks_and_spec_notes(tmp_path: Path) -> None:
    repo = tmp_path / "sup_repo"
    _make_repo(repo)
    (repo / "SPEC.md").write_text("# Spec\n\nInitial spec.\n", encoding="utf-8")

    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.scout.model = "sup-mock"
    orch = FactoryOrchestrator(repo, cfg)

    MockHarness.clear_handlers()

    def sup_handler(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        assert ro is True
        assert "Initial spec." in prompt
        assert "bad eyesight" in prompt
        return (
            json.dumps(
                {
                    "reply": "Queued large-font accessibility task and noted it in SPEC.md.",
                    "spec_additions": ["Default translated text size must be >= 32px with AAA contrast."],
                    "tasks": [
                        {
                            "title": "Add XL/XXL low-vision font size toggle",
                            "description": "Support Large, XL, and XXL font sizes persisted in localStorage.",
                            "acceptance_criteria": ["Persists size choice", "Meets AAA contrast"],
                            "contract_checks": [],
                            "scope_files": ["src/styles.css"],
                            "priority": 95,
                        }
                    ],
                }
            ),
            0,
        )

    MockHarness.register_handler("sup-mock", sup_handler)
    try:
        res = orch.intake("Users have bad eyesight so make the font huge and clear")
        assert res["ok"] is True
        assert len(res["enqueued_ids"]) == 1
        assert res["spec_updated"] is True
        assert ">= 32px" in (repo / "SPEC.md").read_text(encoding="utf-8")
        task = orch.db.get_task(res["enqueued_ids"][0])
        assert task is not None
        assert task.source == "supervisor"
        assert task.priority == 95
        # Verify SPEC.md was auto-committed cleanly
        assert orch.git.is_clean()
    finally:
        MockHarness.clear_handlers()


def test_surgical_retry_preserves_wip_worktree_and_excludes_test_lines(tmp_path: Path) -> None:
    repo = tmp_path / "retry_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-retry"
    cfg.team.judge.model = "judge-retry"
    cfg.team.max_attempts_per_task = 2
    # Tight prod diff cap (15 lines), while test file adds 40 lines!
    cfg.verification.max_diff_lines = 15
    cfg.merge.strategy = "tiered"
    cfg.merge.auto_merge_max_diff_lines = 15

    orch = FactoryOrchestrator(repo, cfg)
    orch.db.enqueue_task(
        title="Add helper with big test suite",
        description="Add is_valid helper and thorough tests",
        acceptance_criteria=["Works cleanly"],
        priority=90,
        max_attempts=2,
    )

    seen_attempts: list[int] = []
    MockHarness.clear_handlers()

    def impl_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        if "PREVIOUS ATTEMPT FAILED" not in prompt:
            seen_attempts.append(1)
            (cwd / "auth.py").write_text(
                "def check_token(t: str) -> bool:\n    return bool(t)\n\ndef is_valid(s: str) -> bool:\n    return len(s) > 0\n",
                encoding="utf-8",
            )
            # 30 lines of tests — should NOT count against prod_diff_lines!
            tests = "\n".join(f"def test_case_{i}():\n    assert is_valid('x{i}')\n" for i in range(15))
            (cwd / "test_auth.py").write_text(
                "from auth import check_token, is_valid\n\ndef test_ok():\n    assert check_token('abc')\n\n" + tests,
                encoding="utf-8",
            )
            return "Attempt 1 done", 0
        else:
            seen_attempts.append(2)
            # Surgical retry: Attempt 1's code MUST ALREADY BE PRESENT in cwd!
            existing = (cwd / "auth.py").read_text(encoding="utf-8")
            assert "def is_valid" in existing
            (cwd / "auth.py").write_text(existing.replace("len(s) > 0", "len(s.strip()) > 0"), encoding="utf-8")
            return "Attempt 2 surgical patch", 0

    judge_calls = {"n": 0}

    def judge_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        judge_calls["n"] += 1
        if judge_calls["n"] == 1:
            return json.dumps({"verdict": "REVISE", "summary": "Trim whitespace", "issues": ["Strip s in is_valid"], "confidence": 0.9}), 0
        return json.dumps({"verdict": "APPROVE", "summary": "Clean!", "issues": [], "confidence": 0.96}), 0

    MockHarness.register_handler("impl-retry", impl_h)
    MockHarness.register_handler("judge-retry", judge_h)
    try:
        r1 = orch.run_once()
        assert r1["action"] == "queued"  # REVISE re-queued with WIP branch saved
        r2 = orch.run_once()
        # auth.py matches pr_required_paths ("**/auth*"), so tiered policy holds it for review —
        # AND prod_diff_lines passed the 15-line cap despite 30+ test lines!
        assert r2["action"] == "awaiting_review"
        assert seen_attempts == [1, 2]
    finally:
        MockHarness.clear_handlers()


def test_find_unwired_modules_detects_orphaned_bricks(tmp_path: Path) -> None:
    from rice_paddy.roles import find_unwired_modules

    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.ts").write_text('import { used } from "./used";\nused();\n', encoding="utf-8")
    (tmp_path / "src" / "used.ts").write_text("export const used = () => 1;\n", encoding="utf-8")
    (tmp_path / "src" / "orphan.ts").write_text("export const orphan = () => 2;\n", encoding="utf-8")

    unwired = find_unwired_modules(tmp_path)
    assert unwired == ["src/orphan.ts"]


def test_supervisor_can_update_and_drop_outdated_tasks_without_gaming_progress(tmp_path: Path) -> None:
    repo = tmp_path / "sup_manage"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.scout.model = "sup-manage"
    orch = FactoryOrchestrator(repo, cfg)

    t_old = orch.db.enqueue_task(
        title="Add Face-to-Face flip button",
        description="Old feature",
        acceptance_criteria=["ok"],
        priority=60,
    )
    t_keep = orch.db.enqueue_task(
        title="Polish chat bubble alignment",
        description="Align bubbles",
        acceptance_criteria=["ok"],
        priority=50,
    )
    t_done = orch.db.enqueue_task(
        title="Already shipped feature",
        description="Merged",
        acceptance_criteria=["ok"],
        priority=80,
    )
    assert t_old and t_keep and t_done
    orch.db.mark_task_merged(t_done.id, "abc12345")

    MockHarness.clear_handlers()

    def sup_handler(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        assert t_old.id in prompt and t_keep.id in prompt
        return (
            json.dumps(
                {
                    "reply": "Dropped the obsolete flip task and bumped bubble alignment to P95.",
                    "spec_additions": [],
                    "tasks": [],
                    "update_tasks": [
                        {"id": t_keep.id, "priority": 95, "title": "Polish chat bubbles left/right"}
                    ],
                    "cancel_tasks": [
                        {"id": t_old.id, "reason": "Owner removed Face-to-Face flip feature"},
                        # Attempt to touch a merged task — must be rejected by DB guard!
                        {"id": t_done.id, "reason": "Should be ignored"},
                    ],
                }
            ),
            0,
        )

    MockHarness.register_handler("sup-manage", sup_handler)
    try:
        res = orch.intake("Drop the flip button task and prioritize chat bubbles")
    finally:
        MockHarness.clear_handlers()

    assert res["ok"] is True
    assert res["updated_ids"] == [t_keep.id]
    assert res["cancelled_ids"] == [t_old.id]

    dropped = orch.db.get_task(t_old.id)
    assert dropped is not None
    assert dropped.status.value == "cancelled"  # NEVER merged!
    assert "Owner removed Face-to-Face flip feature" in dropped.last_error

    updated = orch.db.get_task(t_keep.id)
    assert updated is not None
    assert updated.priority == 95
    assert updated.title == "Polish chat bubbles left/right"
    assert updated.status.value == "queued"

    merged = orch.db.get_task(t_done.id)
    assert merged is not None
    assert merged.status.value == "merged"


