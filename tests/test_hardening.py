"""Behavioral tests for Scout prioritization, Implementer token efficiency, and in-worktree conflict resolution."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.harness import MockHarness
from rice_paddy.models import Task, TaskStatus
from rice_paddy.orchestrator import FactoryOrchestrator
from rice_paddy.roles import (
    SCOUT_SYSTEM_PROMPT,
    build_static_repo_prefix,
    collect_repo_health_signals,
    run_implementer,
    run_scout,
)


def _make_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "calc.py").write_text("def add(a: int, b: int) -> int:\n    return a + b\n", encoding="utf-8")
    (repo / "test_calc.py").write_text(
        "from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=repo, check=True, capture_output=True)


def test_orchestrator_resolves_conflict_in_worktree_before_verifier_and_judge(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "conflict_resolve_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-cr"
    cfg.team.judge.model = "judge-cr"
    cfg.team.fast_path_judge_max_diff_lines = 0  # force Blind Judge so we verify ordering & clean diff

    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Add mul function",
        description="Add mul(a, b) to calc.py and unit test it.",
        acceptance_criteria=["mul(3, 4) == 12", "All tests pass"],
        scope_files=["calc.py", "test_calc.py"],
        priority=90,
    )
    assert task is not None

    stage_order: list[str] = []
    captured_judge_diffs: list[str] = []
    captured_resolver_prompts: list[str] = []

    MockHarness.clear_handlers()

    def impl_or_resolver(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        assert read_only is False
        if "ACTIVE GIT MERGE CONFLICT" in prompt:
            stage_order.append("conflict_resolver")
            captured_resolver_prompts.append(prompt)
            assert "calc.py" in prompt
            assert "<<<<<<<" in prompt
            # Verify conflict markers actually exist in the worktree before resolution
            assert "<<<<<<<" in (cwd / "calc.py").read_text(encoding="utf-8")
            # Resolve cleanly keeping BOTH main's `sub` and this task's `mul`
            (cwd / "calc.py").write_text(
                "def add(a: int, b: int) -> int:\n    return a + b\n\n"
                "def sub(a: int, b: int) -> int:\n    return a - b\n\n"
                "def mul(a: int, b: int) -> int:\n    return a * b\n",
                encoding="utf-8",
            )
            return "Resolved calc.py keeping both sub and mul.", 0

        stage_order.append("implementer")
        (cwd / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def mul(a: int, b: int) -> int:\n    return a * b\n",
            encoding="utf-8",
        )
        (cwd / "test_calc.py").write_text(
            "from calc import add, mul\n\n"
            "def test_add():\n    assert add(2, 3) == 5\n\n"
            "def test_mul():\n    assert mul(3, 4) == 12\n",
            encoding="utf-8",
        )
        # Simulate another parallel worker landing a conflicting commit on `main` right before Phase A ends
        (repo / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def sub(a: int, b: int) -> int:\n    return a - b\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", "parallel worker adds sub"],
            cwd=repo,
            check=True,
            capture_output=True,
        )
        return "Implemented mul.", 0

    def judge_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        stage_order.append("judge")
        captured_judge_diffs.append(prompt)
        assert "<<<<<<<" not in prompt
        assert ">>>>>>>" not in prompt
        return (
            json.dumps(
                {
                    "verdict": "APPROVE",
                    "summary": "Clean conflict-free diff with passing tests.",
                    "issues": [],
                    "confidence": 0.95,
                }
            ),
            0,
        )

    MockHarness.register_handler("impl-cr", impl_or_resolver)
    MockHarness.register_handler("judge-cr", judge_handler)
    try:
        res = orch.run_once()
        assert res["action"] == "merged"
        # Conflict resolution MUST happen BEFORE Blind Judge (and Verifier)!
        assert stage_order == ["implementer", "conflict_resolver", "judge"]
        assert len(captured_resolver_prompts) == 1
        assert len(captured_judge_diffs) == 1

        final_calc = (repo / "calc.py").read_text(encoding="utf-8")
        assert "def sub" in final_calc
        assert "def mul" in final_calc
        assert "<<<<<<<" not in final_calc
        assert "=======" not in final_calc
        assert ">>>>>>>" not in final_calc

        events = [ev["kind"] for ev in orch.db.recent_events(limit=30)]
        assert "conflict_resolving" in events
        assert "conflict_resolved" in events

        # Usage recorded under conflict_resolver role
        with orch.db._tx() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS c FROM token_ledger WHERE task_id = ? AND role = 'conflict_resolver'",
                (task.id,),
            ).fetchone()
            assert row is not None and int(row["c"]) == 1
    finally:
        MockHarness.clear_handlers()


def test_orchestrator_unresolved_conflict_aborts_cleanly_and_blocks_verifier_judge_and_pr(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "conflict_abort_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-unres"
    cfg.team.judge.model = "judge-unres"
    cfg.merge.strategy = "pr_only"
    cfg.merge.open_github_pr = False

    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Add div function",
        description="Add div(a, b) to calc.py.",
        acceptance_criteria=["div works"],
        scope_files=["calc.py"],
        priority=85,
    )
    assert task is not None

    judge_calls = 0
    MockHarness.clear_handlers()

    def impl_or_broken_resolver(
        prompt: str, sys_prompt: str, cwd: Path, read_only: bool
    ) -> tuple[str, int]:
        if "ACTIVE GIT MERGE CONFLICT" in prompt:
            # Simulate a sloppy resolver that leaves conflict markers AND runs `git add`
            subprocess.run(["git", "add", "calc.py"], cwd=cwd, check=True)
            return "Tried to resolve but left markers.", 0

        (cwd / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def div(a: float, b: float) -> float:\n    return a / b\n",
            encoding="utf-8",
        )
        # Land conflicting commit on main
        (repo / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def mod(a: int, b: int) -> int:\n    return a % b\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", "main adds mod"],
            cwd=repo,
            check=True,
            capture_output=True,
        )
        return "Implemented div.", 0

    def judge_should_not_run(
        prompt: str, sys_prompt: str, cwd: Path, read_only: bool
    ) -> tuple[str, int]:
        nonlocal judge_calls
        judge_calls += 1
        return '{"verdict": "APPROVE", "summary": "ok", "issues": [], "confidence": 0.99}', 0

    MockHarness.register_handler("impl-unres", impl_or_broken_resolver)
    MockHarness.register_handler("judge-unres", judge_should_not_run)
    try:
        res = orch.run_once()
        assert res["action"] == "conflict_requeued"
        assert "calc.py" in res["conflicts"]
        # Neither Blind Judge nor PR creation should have run on conflicted work
        assert judge_calls == 0

        reloaded = orch.db.get_task(task.id)
        assert reloaded is not None
        assert reloaded.status == TaskStatus.QUEUED
        assert reloaded.attempts == 0  # requeued without penalty
        assert reloaded.review_ref == ""

        # Main repo must remain completely clean and untouched by conflict markers
        main_src = (repo / "calc.py").read_text(encoding="utf-8")
        assert "def mod" in main_src
        assert "<<<<<<<" not in main_src
        assert orch.git.is_clean()

        events = [ev["kind"] for ev in orch.db.recent_events(limit=20)]
        assert "conflict_unresolved" in events
        assert "pr_conflict_blocked" in events
    finally:
        MockHarness.clear_handlers()


def test_orchestrator_late_pre_merge_conflict_resolves_and_reverifies(tmp_path: Path) -> None:
    repo = tmp_path / "late_conflict_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-late"
    cfg.team.judge.model = "judge-late"
    cfg.team.fast_path_judge_max_diff_lines = 0

    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Add pow_int function",
        description="Add pow_int(a, b) to calc.py and test it.",
        acceptance_criteria=["pow_int(2, 3) == 8"],
        scope_files=["calc.py", "test_calc.py"],
        priority=90,
    )
    assert task is not None

    stages: list[str] = []
    MockHarness.clear_handlers()

    def impl_or_late_resolver(
        prompt: str, sys_prompt: str, cwd: Path, read_only: bool
    ) -> tuple[str, int]:
        if "ACTIVE GIT MERGE CONFLICT" in prompt:
            stages.append("pre_merge_resolver")
            (cwd / "calc.py").write_text(
                "def add(a: int, b: int) -> int:\n    return a + b\n\n"
                "def neg(a: int) -> int:\n    return -a\n\n"
                "def pow_int(a: int, b: int) -> int:\n    return a ** b\n",
                encoding="utf-8",
            )
            return "Resolved late conflict keeping neg and pow_int.", 0

        stages.append("implementer")
        (cwd / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def pow_int(a: int, b: int) -> int:\n    return a ** b\n",
            encoding="utf-8",
        )
        (cwd / "test_calc.py").write_text(
            "from calc import add, pow_int\n\n"
            "def test_add():\n    assert add(2, 3) == 5\n\n"
            "def test_pow_int():\n    assert pow_int(2, 3) == 8\n",
            encoding="utf-8",
        )
        return "Implemented pow_int.", 0

    def judge_with_mid_flight_main_commit(
        prompt: str, sys_prompt: str, cwd: Path, read_only: bool
    ) -> tuple[str, int]:
        stages.append("judge")
        # Simulate another worker merging to `main` WHILE Blind Judge was reviewing!
        (repo / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def neg(a: int) -> int:\n    return -a\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", "late parallel commit adds neg"],
            cwd=repo,
            check=True,
            capture_output=True,
        )
        return '{"verdict": "APPROVE", "summary": "Good", "issues": [], "confidence": 0.96}', 0

    MockHarness.register_handler("impl-late", impl_or_late_resolver)
    MockHarness.register_handler("judge-late", judge_with_mid_flight_main_commit)
    try:
        res = orch.run_once()
        assert res["action"] == "merged"
        assert stages == ["implementer", "judge", "pre_merge_resolver"]
        merged_src = (repo / "calc.py").read_text(encoding="utf-8")
        assert "def neg" in merged_src and "def pow_int" in merged_src
        assert "<<<<<<<" not in merged_src
    finally:
        MockHarness.clear_handlers()


def test_scout_deduplicates_sorts_by_priority_and_surfaces_repo_health_signals(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import rice_paddy.roles as roles_mod

    repo = tmp_path / "scout_signals_repo"
    _make_git_repo(repo)
    (repo / "orphan_helper.py").write_text("def unused():\n    return 1\n", encoding="utf-8")
    (repo / "huge_mod.py").write_text(
        "\n".join(f"X_{i} = {i}" for i in range(430)) + "\n",
        encoding="utf-8",
    )
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.scout.model = "scout-hard"

    recent_tasks = [
        Task(
            id="t-1",
            title="Add caching layer",
            description="Cache results",
            acceptance_criteria=["fast"],
            scope_files=["cache.py"],
            status=TaskStatus.QUEUED,
        ),
        Task(
            id="t-2",
            title="Fix login timeout",
            description="Timeout fix",
            acceptance_criteria=["no timeout"],
            scope_files=["auth.py"],
            status=TaskStatus.MERGED,
        ),
        Task(
            id="t-3",
            title="Stabilize flaky worker retry",
            description="Fix retry bug",
            acceptance_criteria=["passes"],
            scope_files=["src/flaky_worker.py"],
            status=TaskStatus.FAILED,
            last_error="AssertionError in retry loop",
        ),
        Task(
            id="t-4",
            title="Handle socket reset in worker",
            description="Fix socket reset",
            acceptance_criteria=["passes"],
            scope_files=["src/flaky_worker.py"],
            status=TaskStatus.FAILED,
            last_error="ConnectionResetError",
        ),
    ]

    # Mock `shutil.which("gh")` and `subprocess.run` to simulate open GitHub issues cleanly
    real_which = roles_mod.shutil.which
    monkeypatch.setattr(
        roles_mod.shutil,
        "which",
        lambda name: "/usr/bin/gh" if name == "gh" else real_which(name),
    )

    def fake_run(cmd: list[str], **kwargs):
        if cmd[:2] == ["git", "remote"]:
            return SimpleNamespace(returncode=0, stdout="origin\n", stderr="")
        if cmd[:3] == ["gh", "issue", "list"]:
            payload = [
                {
                    "number": 42,
                    "title": "Crash when input payload is empty",
                    "labels": [{"name": "bug"}, {"name": "P0"}],
                }
            ]
            return SimpleNamespace(returncode=0, stdout=json.dumps(payload), stderr="")
        return SimpleNamespace(returncode=1, stdout="", stderr="")

    monkeypatch.setattr(roles_mod.subprocess, "run", fake_run)

    # 1. Verify collect_repo_health_signals
    sig_no_p0 = collect_repo_health_signals(repo, recent_tasks, has_open_p0=False)
    assert len(sig_no_p0.open_github_issues) == 1
    assert sig_no_p0.open_github_issues[0]["number"] == 42
    assert sig_no_p0.open_github_issues[0]["labels"] == ["bug", "P0"]
    assert any("src/flaky_worker.py" in h and "2 failed tasks" in h for h in sig_no_p0.failure_hotspots)
    assert "orphan_helper.py" in sig_no_p0.unwired_modules
    assert any(path == "huge_mod.py" for path, _ in sig_no_p0.oversized_files)

    # Oversized files are suppressed when open P0 milestones exist
    sig_with_p0 = collect_repo_health_signals(repo, recent_tasks, has_open_p0=True)
    assert sig_with_p0.oversized_files == []

    # 2. Verify run_scout prompt signals, dedup, priority sort, and task_kind/rationale preservation
    assert "Value-First Priority Ladder" in SCOUT_SYSTEM_PROMPT
    captured_scout_prompts: list[str] = []

    MockHarness.clear_handlers()

    def scout_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        captured_scout_prompts.append(prompt)
        return (
            json.dumps(
                {
                    "status": "tasks_found",
                    "reason": "Prioritized open bug #42 and worker hotspot.",
                    "tasks": [
                        {
                            "title": "Add caching layer!",
                            "task_kind": "feature",
                            "description": "Duplicate of queued task",
                            "acceptance_criteria": ["done"],
                            "priority": 99,
                        },
                        {
                            "title": "Wire orphan_helper into app",
                            "task_kind": "refactor",
                            "rationale": "Eliminates dead module drift.",
                            "description": "Connect orphan_helper into calc.py.",
                            "acceptance_criteria": ["orphan_helper imported"],
                            "scope_files": ["orphan_helper.py", "calc.py"],
                            "priority": 60,
                        },
                        {
                            "title": "fix login timeout",
                            "task_kind": "bug_fix",
                            "description": "Duplicate of merged task",
                            "acceptance_criteria": ["done"],
                            "priority": 98,
                        },
                        {
                            "title": "Fix crash on empty payload (#42)",
                            "task_kind": "bug_fix",
                            "rationale": "Resolves P0 GitHub issue #42.",
                            "description": "Guard empty payloads cleanly.",
                            "acceptance_criteria": ["empty payload handled"],
                            "scope_files": ["calc.py"],
                            "priority": 95,
                        },
                    ],
                }
            ),
            0,
        )

    MockHarness.register_handler("scout-hard", scout_handler)
    try:
        proposals, res = run_scout(
            harness=MockHarness(cfg.team.scout),
            cfg=cfg,
            repo_path=repo,
            recent_git_log="abc123 initial",
            recent_tasks=recent_tasks,
        )
        assert res.ok
        assert len(captured_scout_prompts) == 1
        sp = captured_scout_prompts[0]
        assert "#42: Crash when input payload is empty" in sp
        assert "src/flaky_worker.py" in sp
        assert "orphan_helper.py" in sp

        # Duplicates removed and remaining proposals sorted descending by priority
        assert [p["title"] for p in proposals] == [
            "Fix crash on empty payload (#42)",
            "Wire orphan_helper into app",
        ]
        assert [p["priority"] for p in proposals] == [95, 60]
        assert proposals[0]["task_kind"] == "bug_fix"
        assert "Rationale: Resolves P0 GitHub issue #42." in proposals[0]["description"]
        assert proposals[1]["task_kind"] == "refactor"
    finally:
        MockHarness.clear_handlers()


def test_implementer_prompt_bounds_repo_map_and_injects_budget_wip_and_playbooks(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "impl_eff_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.implementer.model = "impl-eff"
    cfg.team.judge.model = "judge-eff"
    cfg.team.min_backlog = 0
    cfg.team.max_attempts_per_task = 2
    cfg.team.fast_path_judge_max_diff_lines = 0
    cfg.budget.max_tokens_per_task = 100_000

    # 1. Static repo prefix bounds huge repo maps deterministically
    huge_map = "MAP_LINE\n" * 3000  # 27,000 chars
    p1 = build_static_repo_prefix(
        cfg=cfg, repo_path=repo, repo_map_doc=huge_map, max_repo_map_chars=12_000
    )
    p2 = build_static_repo_prefix(
        cfg=cfg, repo_path=repo, repo_map_doc=huge_map, max_repo_map_chars=12_000
    )
    assert p1 == p2
    assert "... (repo map truncated)" in p1
    assert len(p1) < 15_000

    # 2. Direct run_implementer checks: budget, WIP resume, and task-kind micro-playbooks
    captured: list[tuple[str, str]] = []
    MockHarness.clear_handlers()
    MockHarness.register_handler(
        "impl-eff",
        lambda prompt, sys_prompt, cwd, ro: (captured.append((prompt, sys_prompt)) or "ok", 0),
    )
    try:
        bug_task = Task(
            id="task-bug",
            title="Fix zero division crash in calc",
            description="Handle b == 0 without raising ZeroDivisionError.",
            acceptance_criteria=["returns None when b == 0"],
            scope_files=["calc.py"],
        )
        run_implementer(
            harness=MockHarness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=repo,
            task=bug_task,
            remaining_task_tokens=45_000,
            max_task_tokens=100_000,
            resuming_wip=True,
        )
        bug_prompt, bug_sys = captured[-1]
        assert "Token & Execution Discipline" in bug_sys
        assert "45,000 / 100,000 max" in bug_prompt
        assert "RESUMING PRIOR WIP BRANCH" in bug_prompt
        assert "git diff --stat" in bug_prompt
        assert "Task Playbook (bug_fix)" in bug_prompt
        assert "failing test first" in bug_prompt

        refactor_task = Task(
            id="task-ref",
            title="Decompose calc helpers",
            description="Extract helper functions cleanly without changing behavior.",
            acceptance_criteria=["existing tests still pass"],
            scope_files=["calc.py"],
        )
        run_implementer(
            harness=MockHarness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=repo,
            task=refactor_task,
            resuming_wip=False,
        )
        ref_prompt, _ = captured[-1]
        assert "RESUMING PRIOR WIP BRANCH" not in ref_prompt
        assert "Task Playbook (refactor)" in ref_prompt

        feat_task = Task(
            id="task-feat",
            title="Add power operator support",
            description="Implement power(a, b) end to end.",
            acceptance_criteria=["power(2, 3) == 8"],
            scope_files=["calc.py"],
        )
        run_implementer(
            harness=MockHarness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=repo,
            task=feat_task,
        )
        feat_prompt, _ = captured[-1]
        assert "Task Playbook (feature)" in feat_prompt
    finally:
        MockHarness.clear_handlers()

    # 3. End-to-end orchestrator retry passes remaining budget + resuming_wip=True on attempt 2
    orch = FactoryOrchestrator(repo, cfg)
    t = orch.db.enqueue_task(
        title="Add cube helper",
        description="Add cube(x) to calc.py.",
        acceptance_criteria=["cube(3) == 27"],
        scope_files=["calc.py", "test_calc.py"],
        priority=90,
        max_attempts=2,
    )
    assert t is not None

    attempt_prompts: list[str] = []
    judge_calls = 0
    MockHarness.clear_handlers()

    def impl_retry(prompt: str, sys_prompt: str, cwd: Path, ro: bool) -> tuple[str, int]:
        attempt_prompts.append(prompt)
        (cwd / "calc.py").write_text(
            "def add(a: int, b: int) -> int:\n    return a + b\n\n"
            "def cube(x: int) -> int:\n    return x * x * x\n",
            encoding="utf-8",
        )
        (cwd / "test_calc.py").write_text(
            "from calc import add, cube\n\n"
            "def test_add():\n    assert add(2, 3) == 5\n\n"
            "def test_cube():\n    assert cube(3) == 27\n",
            encoding="utf-8",
        )
        return "implemented cube", 0

    def judge_revise_then_approve(
        prompt: str, sys_prompt: str, cwd: Path, ro: bool
    ) -> tuple[str, int]:
        nonlocal judge_calls
        judge_calls += 1
        if judge_calls == 1:
            return '{"verdict": "REVISE", "summary": "Add edge case test", "issues": ["test cube(0)"], "confidence": 0.4}', 0
        return '{"verdict": "APPROVE", "summary": "LGTM", "issues": [], "confidence": 0.96}', 0

    MockHarness.register_handler("impl-eff", impl_retry)
    MockHarness.register_handler("judge-eff", judge_revise_then_approve)
    try:
        r1 = orch.run_once()
        assert r1["action"] == TaskStatus.QUEUED.value
        r2 = orch.run_once()
        assert r2["action"] == "merged"

        assert len(attempt_prompts) == 2
        assert "Remaining Per-Task Token Budget:" in attempt_prompts[0]
        assert "RESUMING PRIOR WIP BRANCH" not in attempt_prompts[0]
        assert "Remaining Per-Task Token Budget:" in attempt_prompts[1]
        assert "RESUMING PRIOR WIP BRANCH" in attempt_prompts[1]
    finally:
        MockHarness.clear_handlers()


def test_conflict_resolver_error_aborts_cleanly_and_caps_free_conflict_requeues(
    tmp_path: Path,
) -> None:
    """Resolver errors must abort (never commit partial edits) and persistent conflicts must stop looping."""
    repo = tmp_path / "cap_loop_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-cap"
    cfg.team.judge.model = "judge-cap"
    cfg.merge.strategy = "auto"
    orch = FactoryOrchestrator(repo, cfg)
    task = orch.db.enqueue_task(
        title="Add mul function with persistent conflict",
        description="Add mul(a, b) to calc.py.",
        acceptance_criteria=["mul(2, 3) == 6"],
        scope_files=["calc.py", "test_calc.py"],
        priority=90,
        max_attempts=1,
    )
    assert task is not None

    round_num = 0
    MockHarness.clear_handlers()

    def impl_or_failing_resolver(
        prompt: str, sys_prompt: str, cwd: Path, ro: bool
    ) -> tuple[str, int]:
        nonlocal round_num
        if "resolving an active git merge conflict" in sys_prompt:
            # Resolver strips markers incompletely AND exits with non-zero error code!
            # Orchestrator MUST abort rather than committing this half-baked edit.
            (cwd / "calc.py").write_text("BROKEN_PARTIAL_EDIT = True\n", encoding="utf-8")
            return "resolver crashed mid-edit", 1

        round_num += 1
        (cwd / "calc.py").write_text(
            f"def add(a: int, b: int) -> int:\n    return a + b\n\ndef mul_{round_num}(a: int, b: int) -> int:\n    return a * b\n",
            encoding="utf-8",
        )
        # Advance main with a conflicting edit each round so pre_verify always conflicts.
        (repo / "calc.py").write_text(
            f"def add(a: int, b: int) -> int:\n    return a + b\n\ndef main_v{round_num}(a: int, b: int) -> int:\n    return a - b\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", f"main conflict {round_num}"],
            cwd=repo,
            check=True,
            capture_output=True,
        )
        return "implemented", 0

    MockHarness.register_handler("impl-cap", impl_or_failing_resolver)
    try:
        # First 2 rounds: free penalty-free conflict requeues (capped at MAX_FREE_CONFLICT_REQUEUES=2)
        r1 = orch.run_once()
        assert r1["action"] == "conflict_requeued"
        r2 = orch.run_once()
        assert r2["action"] == "conflict_requeued"
        # Third round exceeds the cap and fails cleanly instead of looping forever!
        r3 = orch.run_once()
        assert r3["action"] == TaskStatus.FAILED.value

        # Verify partial edit was aborted and never landed on main
        assert "BROKEN_PARTIAL_EDIT" not in (repo / "calc.py").read_text(encoding="utf-8")
        final_task = orch.db.get_task(task.id)
        assert final_task is not None and final_task.status == TaskStatus.FAILED
    finally:
        MockHarness.clear_handlers()
