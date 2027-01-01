"""Tests for frontier-lab upgrades: visual browser eval, holdout scenarios, milestones, and DESIGN.md."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from rice_paddy.browser_eval import BrowserEvalReport, load_holdout_scenarios, run_browser_evaluation
from rice_paddy.cli import main as cli_main
from rice_paddy.config import VisualEvalConfig, config_path, init_repo_config, load_config, render_config_toml
from rice_paddy.harness import MockHarness
from rice_paddy.milestones import MilestoneStore, read_contracts_doc, read_design_doc
from rice_paddy.models import Task, TaskStatus, VerdictDecision, VerificationReport
from rice_paddy.orchestrator import FactoryOrchestrator
from rice_paddy.roles import build_blind_judge_prompt, run_blind_judge, run_implementer, run_scout


def _make_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "app.py").write_text("def run():\n    return 1\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)


def test_visual_config_toml_roundtrip_and_holdout_scenarios(tmp_path: Path) -> None:
    repo = tmp_path / "vis_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.visual.enabled = True
    cfg.visual.dev_command = "npm run dev -- --port {port}"
    cfg.visual.viewports = ["1440x900", "390x844"]
    config_path(repo).write_text(render_config_toml(cfg), encoding="utf-8")

    reloaded = load_config(repo)
    assert reloaded.visual.enabled is True
    assert reloaded.visual.dev_command == "npm run dev -- --port {port}"
    assert reloaded.visual.viewports == ["1440x900", "390x844"]

    # Holdout scenarios in .factory/scenarios/ are loaded cleanly
    sdir = repo / ".rice-paddy" / "scenarios"
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "live_translate.json").write_text(
        json.dumps(
            {
                "name": "Real Cantonese translation",
                "steps": [{"action": "fill", "selector": "textarea", "value": "Hello"}],
                "assert_not_contains": "[粵語]",
            }
        ),
        encoding="utf-8",
    )
    scenarios = load_holdout_scenarios(repo, reloaded.visual.scenarios_dir)
    assert len(scenarios) == 1
    assert scenarios[0]["name"] == "Real Cantonese translation"
    assert scenarios[0]["assert_not_contains"] == "[粵語]"

    # Disabled visual eval returns clean skipped report without spawning processes
    disabled_rep = run_browser_evaluation(
        repo_path=repo,
        worktree_path=repo,
        cfg=VisualEvalConfig(enabled=False),
        task_id="task-1",
        attempt=1,
    )
    assert disabled_rep.enabled is False
    assert disabled_rep.passed is True


def test_milestone_p0_gate_and_design_doc_injection(tmp_path: Path) -> None:
    repo = tmp_path / "ms_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    (repo / "DESIGN.md").write_text(
        "# Design Contract\n- High-contrast 24px+ Cantonese typography\n- Zero generic AI slop\n",
        encoding="utf-8",
    )

    assert cli_main(["milestone", "add", "Real MediaRecorder mic capture", "--priority", "P0", "--repo", str(repo)]) == 0
    assert cli_main(["milestone", "list", "--repo", str(repo)]) == 0
    store = MilestoneStore(repo)
    ms_list = store.list_milestones()
    assert len(ms_list) == 1
    assert len(store.open_p0()) == 1

    # Scout prompt must include HARD P0 GATE RULE + DESIGN.md!
    captured_prompt = ""
    MockHarness.clear_handlers()

    def scout_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal captured_prompt
        captured_prompt = prompt
        return json.dumps({"tasks": []}), 0

    cfg = load_config(repo)
    cfg.team.scout.model = "scout-ms"
    MockHarness.register_handler("scout-ms", scout_h)
    try:
        from rice_paddy.harness import create_harness

        run_scout(
            harness=create_harness(cfg.team.scout),
            cfg=cfg,
            repo_path=repo,
            recent_git_log="",
            recent_tasks=[],
        )
    finally:
        MockHarness.clear_handlers()

    assert "HARD P0 GATE RULE" in captured_prompt
    assert "Real MediaRecorder mic capture" in captured_prompt
    assert "High-contrast 24px+ Cantonese typography" in captured_prompt

    # Marking milestone done clears the open P0 gate
    assert cli_main(["milestone", "done", ms_list[0].id, "--repo", str(repo)]) == 0
    assert store.open_p0() == []

    # Blind Judge prompt includes live browser screenshots, holdout failures, DESIGN.md, and taste rubric
    rep = BrowserEvalReport(
        enabled=True,
        executed=True,
        passed=False,
        url="http://127.0.0.1:5199/",
        screenshots=[{"viewport": "1280x800", "path": "/tmp/1280x800.png"}],
        page_errors=["[1280x800] ReferenceError: mic is not defined"],
        scenario_results=[{"name": "Mic capture", "passed": False, "error": "Forbidden text [粵語] appeared"}],
    )
    t = Task(id="task-vis", title="Polish UI", description="Upgrade UI", acceptance_criteria=["Clean layout"])
    jp = build_blind_judge_prompt(
        task=t,
        diff_text="+<h1>Hello</h1>",
        verification=VerificationReport(passed=True, summary="ok", diff_lines=1, files_changed=["index.html"]),
        browser_eval=rep,
        design_doc=read_design_doc(repo),
        taste_rubric=cfg.visual.taste_rubric,
    )
    assert "LIVE BROWSER & VISUAL EVALUATION" in jp
    assert "/tmp/1280x800.png" in jp
    assert "ReferenceError: mic is not defined" in jp
    assert "DESIGN.md CONTRACT" in jp
    assert "VISUAL & TASTE RUBRIC" in jp


def test_contracts_guard_and_http_5xx_prompt_block(tmp_path: Path) -> None:
    repo = tmp_path / "contracts_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    assert cfg.visual.fail_on_http_5xx is True

    contracts_file = repo / ".rice-paddy" / "contracts.md"
    contracts_file.write_text(
        "# Shared Contracts\n- Local MLX server listens on http://127.0.0.1:8080\n- Vite proxies /api/local -> 8080\n",
        encoding="utf-8",
    )
    wt_dir = tmp_path / "other_worktree"
    wt_dir.mkdir()
    doc = read_contracts_doc(wt_dir, fallback_repo_path=repo)
    assert "127.0.0.1:8080" in doc

    captured_impl = ""
    MockHarness.clear_handlers()

    def impl_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal captured_impl
        captured_impl = prompt
        return "done", 0

    cfg.team.implementer.model = "impl-contracts"
    MockHarness.register_handler("impl-contracts", impl_h)
    try:
        from rice_paddy.harness import create_harness

        run_implementer(
            harness=create_harness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=wt_dir,
            task=Task(id="task-c1", title="Wire proxy", description="Check proxy", acceptance_criteria=["Matches port"]),
            contracts_doc=doc,
        )
    finally:
        MockHarness.clear_handlers()

    assert "SHARED INTEGRATION CONTRACTS" in captured_impl
    assert "127.0.0.1:8080" in captured_impl

    rep = BrowserEvalReport(
        enabled=True,
        executed=True,
        passed=False,
        url="http://127.0.0.1:5199/",
        http_errors=["[scenario:settings] HTTP 500 POST http://127.0.0.1:5199/api/local/api/tts"],
    )
    jp = build_blind_judge_prompt(
        task=Task(id="task-c1", title="Wire proxy", description="Check proxy", acceptance_criteria=["No 500s"]),
        diff_text="+proxy: 8080",
        verification=VerificationReport(passed=True, summary="ok", diff_lines=1, files_changed=["vite.config.ts"]),
        browser_eval=rep,
        contracts_doc=doc,
    )
    assert "HTTP 5xx Server/Proxy Errors:" in jp
    assert "HTTP 500 POST" in jp
    assert "SHARED INTEGRATION CONTRACTS" in jp


def test_scout_backpressure_when_prs_pile_up(tmp_path: Path) -> None:
    repo = tmp_path / "bp_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["true"])
    orch = FactoryOrchestrator(repo)

    for idx in range(3):
        t = orch.db.enqueue_task(
            title=f"Pending PR task {idx}",
            description="Waiting for merge",
            acceptance_criteria=["ok"],
            deduplicate=False,
        )
        assert t is not None
        orch.db.mark_task_awaiting_review(t.id, f"pr/#{idx + 1}")

    scout_calls = 0
    MockHarness.clear_handlers()

    def scout_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal scout_calls
        scout_calls += 1
        return json.dumps({"tasks": []}), 0

    orch.cfg.team.scout.model = "scout-bp"
    MockHarness.register_handler("scout-bp", scout_h)
    try:
        res = orch.run_once()
    finally:
        MockHarness.clear_handlers()

    assert scout_calls == 0
    assert res["action"] == "idle"
    events = orch.db.recent_events(limit=10)
    assert any(ev["kind"] == "scout_backpressure" for ev in events)


def test_json_repair_retry_for_scout_and_blind_judge(tmp_path: Path) -> None:
    repo = tmp_path / "repair_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["true"])
    cfg = load_config(repo)

    scout_attempt = 0
    judge_attempt = 0
    MockHarness.clear_handlers()

    def scout_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal scout_attempt
        scout_attempt += 1
        if scout_attempt == 1:
            return "Here are my ideas: 1) Fix auth bug (not valid JSON)", 0
        return json.dumps(
            {
                "tasks": [
                    {
                        "title": "Fix auth bug",
                        "description": "Handle empty token",
                        "acceptance_criteria": ["Rejects empty token"],
                        "scope_files": ["app.py"],
                        "priority": 80,
                    }
                ]
            }
        ), 0

    def judge_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal judge_attempt
        judge_attempt += 1
        if judge_attempt == 1:
            return "Looks good overall, I approve this diff with 0.92 confidence.", 0
        return json.dumps(
            {
                "verdict": "APPROVE",
                "summary": "Clean diff and passing tests.",
                "issues": [],
                "confidence": 0.92,
            }
        ), 0

    cfg.team.scout.model = "scout-repair"
    cfg.team.judge.model = "judge-repair"
    MockHarness.register_handler("scout-repair", scout_h)
    MockHarness.register_handler("judge-repair", judge_h)
    try:
        from rice_paddy.harness import create_harness

        proposals, _ = run_scout(
            harness=create_harness(cfg.team.scout),
            cfg=cfg,
            repo_path=repo,
            recent_git_log="",
            recent_tasks=[],
        )
        verdict, _ = run_blind_judge(
            harness=create_harness(cfg.team.judge),
            worktree_path=repo,
            task=Task(id="task-r1", title="Fix auth bug", description="Fix", acceptance_criteria=["ok"]),
            diff_text="+return 2",
            verification=VerificationReport(passed=True, summary="ok", diff_lines=1, files_changed=["app.py"]),
        )
    finally:
        MockHarness.clear_handlers()

    assert scout_attempt == 2
    assert len(proposals) == 1
    assert proposals[0]["title"] == "Fix auth bug"
    assert judge_attempt == 2
    assert verdict.decision == VerdictDecision.APPROVE
    assert verdict.confidence == 0.92


def test_scout_auto_idles_when_milestones_done_and_filters_test_slop(tmp_path: Path) -> None:
    repo = tmp_path / "slop_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["true"])
    cfg = load_config(repo)
    cfg.team.scout.model = "scout-slop"
    orch = FactoryOrchestrator(repo, cfg)

    # 1. When all milestones are done, Scout auto-idles instead of inventing busywork
    store = MilestoneStore(repo)
    m = store.add(title="Ship core MVP", priority="P0")
    store.mark_done(m.id)

    scout_calls = 0
    MockHarness.clear_handlers()

    def scout_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal scout_calls
        scout_calls += 1
        return json.dumps(
            {
                "tasks": [
                    {
                        "title": "Verify foo edge cases",
                        "description": "Add more unit tests",
                        "acceptance_criteria": ["passes"],
                        "scope_files": ["tests/test_foo.py"],
                        "priority": 50,
                    },
                    {
                        "title": "Fix real memory leak in worker",
                        "description": "Close file handle",
                        "acceptance_criteria": ["handle closed"],
                        "scope_files": ["src/worker.py", "tests/test_worker.py"],
                        "priority": 80,
                    },
                ]
            }
        ), 0

    orch.cfg.team.scout.model = "scout-slop"
    MockHarness.register_handler("scout-slop", scout_h)
    try:
        res = orch.run_once()
        assert scout_calls == 0
        assert res["action"] == "idle"
        assert any(ev["kind"] == "scout_idle" for ev in orch.db.recent_events(limit=5))

        # 2. When a new open milestone is added and baseline >= 50, test-only slop is filtered
        store.add(title="Ship v2 feature", priority="P0")
        orch.db.set_kv("baseline_test_count", "120")
        added = orch._run_scout_phase()
        assert scout_calls == 1
        assert added == 1  # Only the real production fix was enqueued!
        queued = [t for t in orch.db.list_tasks(limit=10) if t.status == TaskStatus.QUEUED]
        assert len(queued) == 1
        assert queued[0].title == "Fix real memory leak in worker"
        assert any(ev["kind"] == "scout_filtered" for ev in orch.db.recent_events(limit=5))
    finally:
        MockHarness.clear_handlers()


def test_static_prefix_kv_cache_ordering_and_fast_path_judge(tmp_path: Path) -> None:
    repo = tmp_path / "cache_repo"
    _make_repo(repo)
    (repo / "SPEC.md").write_text("# Spec\nKeep responses fast.\n", encoding="utf-8")
    (repo / "DESIGN.md").write_text("# Design\nCrisp typography.\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add spec and design"], cwd=repo, check=True, capture_output=True)
    init_repo_config(repo, harness="mock", commands=["true"])
    cfg = load_config(repo)
    cfg.team.implementer.model = "impl-prefix"
    cfg.team.judge.model = "judge-fastpath"
    cfg.team.fast_path_judge_max_diff_lines = 35

    prompts: list[str] = []
    MockHarness.clear_handlers()

    def impl_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        prompts.append(prompt)
        if cwd.resolve() != repo.resolve():
            (cwd / "app.py").write_text(f"def run():\n    return {len(prompts) + 1}\n", encoding="utf-8")
        return "updated", 0

    judge_calls = 0

    def judge_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal judge_calls
        judge_calls += 1
        return json.dumps({"verdict": "APPROVE", "summary": "ok", "issues": [], "confidence": 0.95}), 0

    MockHarness.register_handler("impl-prefix", impl_h)
    MockHarness.register_handler("judge-fastpath", judge_h)
    try:
        from rice_paddy.harness import create_harness

        # Two different tasks with different volatile learnings MUST share a byte-identical static prefix!
        run_implementer(
            harness=create_harness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=repo,
            task=Task(id="t1", title="Task A", description="Do A", acceptance_criteria=["A"]),
            learnings="- Learning 1",
        )
        run_implementer(
            harness=create_harness(cfg.team.implementer),
            cfg=cfg,
            worktree_path=repo,
            task=Task(id="t2", title="Task B", description="Do B", acceptance_criteria=["B"]),
            learnings="- Learning 1\n- Learning 2 (mutated!)",
        )
        assert len(prompts) == 2
        sep = "\n=== DYNAMIC SESSION CONTEXT ===\n"
        assert sep in prompts[0] and sep in prompts[1]
        assert prompts[0].split(sep)[0] == prompts[1].split(sep)[0]

        # Blind Judge prompt places static contracts BEFORE dynamic task specification
        jp = build_blind_judge_prompt(
            task=Task(id="t1", title="Task A", description="Do A", acceptance_criteria=["A"]),
            diff_text="+x=1",
            verification=VerificationReport(passed=True, summary="ok", diff_lines=1, files_changed=["app.py"]),
            design_doc="Crisp typography",
            contracts_doc="Port 8080",
        )
        assert jp.index("DESIGN.md CONTRACT") < jp.index("=== TASK SPECIFICATION ===")
        assert jp.index("SHARED INTEGRATION CONTRACTS") < jp.index("=== TASK SPECIFICATION ===")

        # Fast-path Blind Judge skips LLM Judge on tiny non-UI diff, but STILL runs on CSS/UI files!
        orch = FactoryOrchestrator(repo, cfg)
        assert orch._can_fast_path_judge(files_changed=["app.py"], prod_diff_lines=5, browser_eval=None, metric_eval=None) is True
        assert orch._can_fast_path_judge(files_changed=["src/styles.css"], prod_diff_lines=5, browser_eval=None, metric_eval=None) is False
        assert orch._can_fast_path_judge(files_changed=["app.py"], prod_diff_lines=80, browser_eval=None, metric_eval=None) is False

        orch.cfg.team.min_backlog = 0
        orch.db.enqueue_task(title="Tiny non-UI fix", description="Return 2", acceptance_criteria=["ok"], priority=90)
        res = orch.run_once()
        assert res["action"] == "merged"
        assert judge_calls == 0
        assert any(ev["kind"] == "judge_fast_path" for ev in orch.db.recent_events(limit=5))
    finally:
        MockHarness.clear_handlers()


def test_repo_map_generation_and_judge_catch_distillation(tmp_path: Path) -> None:
    from rice_paddy.memory import LearningsStore
    from rice_paddy.repo_map import read_repo_map, refresh_repo_map
    from rice_paddy.roles import build_static_repo_prefix

    repo = tmp_path / "compound_repo"
    _make_repo(repo)
    (repo / "src").mkdir()
    (repo / "tests").mkdir()
    (repo / "src" / "router.ts").write_text(
        "export function routeRequest() { return 1; }\nexport class RouterEngine {}\n",
        encoding="utf-8",
    )
    (repo / "tests" / "router.test.ts").write_text("test('ok', () => {});\n", encoding="utf-8")
    init_repo_config(repo, harness="mock", commands=["true"])
    cfg = load_config(repo)

    # 1. Zero-LLM repo_map.md captures exports + matched test file and injects into static prefix
    map_path = refresh_repo_map(repo)
    assert map_path is not None and map_path.exists()
    content = read_repo_map(repo)
    assert "src/router.ts" in content
    assert "routeRequest" in content
    assert "RouterEngine" in content
    assert "tests/router.test.ts" in content

    prefix = build_static_repo_prefix(cfg=cfg, repo_path=repo)
    assert "Repository Symbol Map" in prefix
    assert "routeRequest" in prefix

    # 2. Automatic distillation promotes recurring Blind Judge catches (>= 2x) to Durable Rules
    orch = FactoryOrchestrator(repo, cfg)
    for idx in range(2):
        task = orch.db.enqueue_task(
            title=f"UI polish task {idx}",
            description="Polish mobile layout",
            acceptance_criteria=["No clipping at 390x844"],
            deduplicate=False,
        )
        assert task is not None
        rid = orch.db.create_run(task_id=task.id, attempt=1, branch=f"b{idx}", worktree_path=str(repo))
        orch.db.finish_run(
            rid,
            status="judge_revise",
            judge_decision="REVISE",
            judge_data={
                "decision": "REVISE",
                "summary": "Mobile clipping",
                "issues": ["Mobile 390x844 bottom dock clips segmented switch"],
                "confidence": 0.9,
            },
        )

    store = LearningsStore(repo)
    store.record("rule", "Always run typecheck before build")
    promoted = store.distill_from_db(orch.db, min_occurrences=2)
    assert promoted == 1
    md = store.read_for_prompt()
    assert "## Durable Rules (Auto-Distilled from Recurring Catches)" in md
    assert "(rule) Always run typecheck before build" in md
    assert "[x2] Mobile 390x844 bottom dock clips segmented switch" in md


def test_pr_template_standard_and_clickable_pr_links(tmp_path: Path, monkeypatch) -> None:
    """PR bodies follow a concise human-QA template, retries reuse PR URLs, and UI links PRs."""
    from types import SimpleNamespace
    from rice_paddy.git_ops import GitWorktreeManager
    from rice_paddy.models import JudgeVerdict, Task, VerdictDecision, VerificationReport
    from rice_paddy.orchestrator import format_pr_body

    # 1. Human-readable PR template with Summary, capped Changes, QA Checklist, Automated Checks
    task = Task(
        id="task-qa123",
        title="Add theme switcher with WCAG AAA contrast",
        description="Adds a persistent theme switcher in the header with light/dark/high-contrast options.",
        acceptance_criteria=[
            "Theme persists across reload via localStorage",
            "All buttons maintain >= 7:1 contrast ratio",
        ],
    )
    files = [f"src/mod_{i}.ts" for i in range(15)]
    ver = VerificationReport(passed=True, summary="All 42 checks passed")
    verdict = JudgeVerdict(
        decision=VerdictDecision.APPROVE,
        summary="Clean implementation with solid test coverage.",
        issues=[],
        confidence=0.93,
    )
    body = format_pr_body(
        task=task,
        branch="factory/task-qa123-a1",
        diff_lines=180,
        files_changed=files,
        merge_reason="Diff exceeds auto-merge threshold (180 > 120)",
        ver=ver,
        verdict=verdict,
    )
    assert "## Summary" in body
    assert "## Changes" in body
    assert "## QA Checklist" in body
    assert "- [ ] Theme persists across reload via localStorage" in body
    assert "- [ ] All buttons maintain >= 7:1 contrast ratio" in body
    assert "## Automated Checks" in body
    assert "**Verification:** PASS — All 42 checks passed" in body
    assert "**Blind Judge:** APPROVE (0.93)" in body
    assert "…and 3 more file(s)" in body
    assert "`task-qa123`" in body

    # 2. commit_for_review falls back to existing PR URL via `gh pr view` + `gh pr edit` on retry
    repo = tmp_path / "pr_repo"
    _make_repo(repo)
    gm = GitWorktreeManager(repo, "main")
    wt = gm.create_worktree("task-qa123", 1)
    (wt.worktree_path / "app.py").write_text("print('hi')\n", encoding="utf-8")

    gh_calls: list[list[str]] = []

    def fake_git(cwd, args, check=True):
        if args[:1] == ["remote"]:
            return SimpleNamespace(returncode=0, stdout="origin\n", stderr="")
        if args[:1] == ["push"]:
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return orig_git(cwd, args, check=check)

    def fake_run(cmd, **kwargs):
        gh_calls.append(cmd)
        if cmd[:3] == ["gh", "pr", "create"]:
            return SimpleNamespace(returncode=1, stdout="", stderr="a pull request already exists")
        if cmd[:3] == ["gh", "pr", "view"]:
            return SimpleNamespace(returncode=0, stdout="https://github.com/org/repo/pull/42\n", stderr="")
        if cmd[:3] == ["gh", "pr", "edit"]:
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    import rice_paddy.git_ops as git_ops_mod
    orig_git = git_ops_mod._git
    monkeypatch.setattr(git_ops_mod, "_git", fake_git)
    monkeypatch.setattr(git_ops_mod.shutil, "which", lambda name: "/usr/bin/gh" if name == "gh" else None)
    monkeypatch.setattr(git_ops_mod.subprocess, "run", fake_run)

    _, review_ref = gm.commit_for_review(wt, "feat: theme", pr_title=task.title, pr_body=body, open_github_pr=True)
    assert review_ref == "https://github.com/org/repo/pull/42"
    assert any(c[:3] == ["gh", "pr", "view"] for c in gh_calls)
    assert any(c[:3] == ["gh", "pr", "edit"] for c in gh_calls)

    # 3. Dashboard UI renders clickable PR links across card, inspector, brief, and events
    static_dir = Path(__file__).resolve().parents[1] / "src" / "rice_paddy" / "static"
    kanban_js = (static_dir / "kanban.js").read_text(encoding="utf-8")
    index_html = (static_dir / "index.html").read_text(encoding="utf-8")
    app_js = (static_dir / "app.js").read_text(encoding="utf-8")
    ui_bundle = index_html + "\n" + app_js
    assert "k-tag-pr-link" in kanban_js
    assert "td-open-pr-btn" in kanban_js
    assert "tlb-pr-link" in ui_bundle
    assert 'id="btn-open-pr"' in ui_bundle
    assert "event-pr-link" in ui_bundle


def test_living_codebase_guide_and_security_profile(tmp_path: Path) -> None:
    """Codebase Guide generates light docs + layered Mermaid/SVG + evolves on merge; security profile & lens work."""
    from rice_paddy.codebase_guide import build_codebase_guide, refresh_codebase_guide
    from rice_paddy.config import init_repo_config, load_config
    from rice_paddy.models import Task, VerificationReport
    from rice_paddy.orchestrator import FactoryOrchestrator
    from rice_paddy.profiles import PROFILES, get_profile
    from rice_paddy.roles import build_blind_judge_prompt

    repo = tmp_path / "guide_repo"
    _make_repo(repo)
    (repo / "src").mkdir()
    (repo / "src" / "app.py").write_text(
        '"""Web UI entrypoint."""\nfrom .service import handle_request\n\ndef render_app():\n    return handle_request()\n',
        encoding="utf-8",
    )
    (repo / "src" / "service.py").write_text(
        '"""Request orchestrator."""\nfrom .db import fetch_user\n\ndef handle_request():\n    return fetch_user()\n',
        encoding="utf-8",
    )
    (repo / "src" / "db.py").write_text(
        '"""SQLite persistence layer."""\ndef fetch_user():\n    return {"id": 1}\n',
        encoding="utf-8",
    )
    init_repo_config(repo, harness="mock", commands=["true"], profile="web")
    cfg = load_config(repo)
    orch = FactoryOrchestrator(repo, cfg)

    # Record a merged feature + run touching src/service.py so the guide reflects evolution
    t = orch.db.enqueue_task(
        title="Add user profile endpoint",
        description="Exposes GET /api/profile backed by SQLite.",
        acceptance_criteria=["Returns user profile JSON"],
        deduplicate=False,
    )
    assert t is not None
    rid = orch.db.create_run(task_id=t.id, attempt=1, branch="factory/t1", worktree_path=str(repo))
    orch.db.finish_run(rid, status="merged", files_changed=["src/service.py"], merged_commit="abc12345")
    orch.db.mark_task_merged(t.id, "abc12345")

    out_path = refresh_codebase_guide(repo)
    assert out_path is not None and out_path.exists()
    guide = build_codebase_guide(repo)
    md = out_path.read_text(encoding="utf-8")

    assert "# " in md and "## System Architecture" in md and "## Modules & Public Interfaces" in md
    assert "handle_request()" in md
    assert "fetch_user()" in md
    assert "```mermaid" in md and "flowchart LR" in md
    assert any(l["key"] == "ui" and l["modules"] for l in guide["architecture"]["layers"])
    assert any(l["key"] == "infra" and l["modules"] for l in guide["architecture"]["layers"])
    assert len(guide["architecture"]["layer_flows"]) >= 1
    assert guide["stats"]["interfaces"] >= 3
    assert guide["architecture"]["recently_evolved_count"] >= 1

    # Security Engineer profile + composable security_lens on non-security profiles
    assert "security" in PROFILES
    sec = get_profile("appsec")
    assert sec.name == "security"
    assert sec.merge_strategy == "pr_only"
    assert "OWASP" in sec.description or "injection" in sec.judge_rubric.lower()

    # Composable security_lens injects Security Engineer Audit Rubric into a web profile Judge prompt
    jprompt = build_blind_judge_prompt(
        task=Task(id="t-sec", title="Add login", description="Auth", acceptance_criteria=["Safe"]),
        diff_text="+def login(): pass",
        verification=VerificationReport(passed=True, summary="ok"),
        profile_name="web",
        security_lens=True,
    )
    assert "VISUAL" in jprompt or "Web & Full-Stack" in jprompt
    assert "SECURITY ENGINEER AUDIT RUBRIC" in jprompt
    assert "SQLi" in jprompt


def test_existing_repo_onboarding_guards_prevent_false_compost(tmp_path: Path) -> None:
    """Clean-HEAD baseline, summed multi-suite ratchet, monorepo detection, PATH hints, and exit-127 refund."""
    from rice_paddy.config import (
        VerificationConfig,
        detect_verification_commands,
        init_repo_config,
        load_config,
    )
    from rice_paddy.harness import MockHarness
    from rice_paddy.orchestrator import FactoryOrchestrator
    from rice_paddy.roles import build_static_repo_prefix
    from rice_paddy.verifier import DeterministicVerifier

    # 1. Multi-suite verification sums passing test counts across commands (36 + 26 = 62)
    repo = tmp_path / "mono_repo"
    _make_repo(repo)
    (repo / "backend" / "tests").mkdir(parents=True)
    (repo / "frontend").mkdir()
    (repo / "frontend" / "package.json").write_text(
        '{"name": "fe", "scripts": {"test": "vitest run"}}',
        encoding="utf-8",
    )
    # Untracked Makefile must NOT be picked over real monorepo commands
    (repo / "Makefile").write_text("test:\n\techo hi\n", encoding="utf-8")
    detected = detect_verification_commands(repo)
    assert any("backend/tests" in c for c in detected)
    assert any("cd frontend &&" in c for c in detected)
    assert "make test" not in detected

    # 2. Multi-command test count summing
    ver = DeterministicVerifier(
        VerificationConfig(commands=['echo "36 passed"', 'echo "26 passed"'])
    )
    ok, total, _ = ver.measure_baseline(repo)
    assert ok and total == 62

    # 3. Clean-HEAD baseline ignores untracked dirty test files on main
    (repo / "test_committed.txt").write_text("1", encoding="utf-8")
    subprocess.run(["git", "add", "test_committed.txt"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "commit 1 test"], cwd=repo, check=True, capture_output=True)
    # Add an untracked file on main that would print a higher count if run on dirty repo_path
    (repo / "untracked_extra.txt").write_text("extra", encoding="utf-8")
    init_repo_config(
        repo,
        harness="mock",
        commands=['sh -c \'if [ -f untracked_extra.txt ]; then echo "26 passed"; else echo "13 passed"; fi\''],
    )
    cfg = load_config(repo)
    assert cfg.budget.max_tokens_per_window == 1_500_000
    assert cfg.verification.max_diff_lines == 1000
    orch = FactoryOrchestrator(repo, cfg)
    baseline = orch.ensure_baseline_ratchet()
    assert baseline == 13

    # 4. Static prefix surfaces available CLI tools
    prefix = build_static_repo_prefix(cfg=cfg, repo_path=repo)
    assert "Available CLI Tools:" in prefix

    # 5. Missing binary (exit 127) refunds attempt and pauses instead of composting the task
    MockHarness.clear_handlers()

    def _impl_handler(prompt, sys_p, cwd, ro):
        (cwd / "README.md").write_text("# Updated\n", encoding="utf-8")
        return "done", 0

    MockHarness.register_handler("default", _impl_handler)
    t = orch.db.enqueue_task(
        title="Task with missing tool contract check",
        description="Edit readme",
        acceptance_criteria=["Updated"],
        contract_checks=["definitely_nonexistent_binary_xyz_123 --version"],
        deduplicate=False,
    )
    assert t is not None
    orch.cfg.team.min_backlog = 0
    res = orch.run_once()
    assert res["action"] == "env_setup_error"
    reloaded = orch.db.get_task(t.id)
    assert reloaded is not None
    assert reloaded.status.value == "queued"
    assert reloaded.attempts == 0
    assert orch.db.get_kv("factory_state") == "paused"
    MockHarness.clear_handlers()


def test_declarative_roles_readiness_audit_and_owner_question_handoff(tmp_path: Path) -> None:
    """Declarative .rice-paddy/roles/*.md, readiness check with overrides, and QUESTION_FOR_OWNER handoff."""
    import json
    from rice_paddy.config import init_repo_config, load_config
    from rice_paddy.custom_roles import render_matching_roles_block, render_matching_workflow_block
    from rice_paddy.harness import MockHarness
    from rice_paddy.orchestrator import FactoryOrchestrator
    from rice_paddy.readiness import run_readiness_audit

    repo = tmp_path / "openfactory_inspired_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["true"])
    pdir = repo / ".rice-paddy"

    # 1. Declarative custom role scoped to payments/* + custom migration workflow
    (pdir / "roles").mkdir(parents=True)
    (pdir / "roles" / "payment-security.md").write_text(
        "---\nname: Payment Security Reviewer\nstage: judge\npaths: **/payments*\n---\n"
        "Verify idempotency keys and zero negative charge amounts.\n",
        encoding="utf-8",
    )
    (pdir / "workflows").mkdir(parents=True)
    (pdir / "workflows" / "migration.md").write_text(
        "---\nname: Schema Migration\nkeywords: migration, schema\n---\n"
        "Always write backwards-compatible additive migrations first.\n",
        encoding="utf-8",
    )

    assert "Payment Security Reviewer" in render_matching_roles_block(
        repo, stage="judge", files=["src/payments.py"]
    )
    assert render_matching_roles_block(repo, stage="judge", files=["src/readme.md"]) == ""
    assert "additive migrations" in render_matching_workflow_block(
        repo, task_title="Add user schema migration"
    )

    # 2. Readiness audit passes on clean repo, catches missing binary, respects 180-day override
    (repo / "SPEC.md").write_text("# App Spec\n", encoding="utf-8")
    subprocess.run(["git", "add", "SPEC.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add spec"], cwd=repo, check=True, capture_output=True)
    audit = run_readiness_audit(repo)
    assert audit["ok"] is True
    assert audit["passed"] == audit["total"]

    # Dirty file triggers git_clean_head failure, then readiness.json override marks it 'answered'
    (repo / "scratch.tmp").write_text("dirty", encoding="utf-8")
    audit_dirty = run_readiness_audit(repo)
    row_dirty = next(r for r in audit_dirty["rows"] if r["id"] == "git_clean_head")
    assert row_dirty["status"] == "fail"
    (pdir / "readiness.json").write_text(
        json.dumps({"answers": {"git_clean_head": {"skip": "Local WIP", "on": "2026-12-27"}}}),
        encoding="utf-8",
    )
    audit_ov = run_readiness_audit(repo)
    row_ov = next(r for r in audit_ov["rows"] if r["id"] == "git_clean_head")
    assert row_ov["status"] == "answered"
    assert row_ov["ok"] is True

    # 3. QUESTION_FOR_OWNER pauses task in awaiting_answer (refunds attempt) and answer resumes it
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    orch = FactoryOrchestrator(repo, cfg)
    MockHarness.clear_handlers()
    MockHarness.register_handler(
        "default",
        lambda p, s, cwd, ro: (
            "QUESTION_FOR_OWNER: Should refunds allow partial amounts? (Recommended: yes)",
            0,
        ),
    )
    t = orch.db.enqueue_task(
        title="Add refund endpoint",
        description="Support refunds",
        acceptance_criteria=["Works"],
        deduplicate=False,
    )
    assert t is not None
    res = orch.run_once()
    assert res["action"] == "awaiting_answer"
    paused = orch.db.get_task(t.id)
    assert paused is not None
    assert paused.status.value == "awaiting_answer"
    assert paused.attempts == 0
    assert "partial amounts" in paused.last_error

    resumed = orch.db.answer_task_question(t.id, "Yes, support partial refunds up to original charge.")
    assert resumed is not None
    assert resumed.status.value == "queued"
    assert "OWNER ANSWER: Yes, support partial refunds" in resumed.last_error
    MockHarness.clear_handlers()


def test_sync_merged_github_prs_moves_awaiting_review_to_merged(tmp_path: Path, monkeypatch) -> None:
    """Merged GitHub PRs automatically move awaiting_review tasks to merged on next cycle."""
    import json
    from types import SimpleNamespace
    import rice_paddy.orchestrator as orch_mod
    from rice_paddy.config import init_repo_config, load_config
    from rice_paddy.orchestrator import FactoryOrchestrator

    repo = tmp_path / "sync_pr_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["true"])
    orch = FactoryOrchestrator(repo, load_config(repo))

    t1 = orch.db.enqueue_task(title="PR merged on GitHub", description="d", acceptance_criteria=["ok"], deduplicate=False)
    t2 = orch.db.enqueue_task(title="PR closed on GitHub", description="d", acceptance_criteria=["ok"], deduplicate=False)
    assert t1 and t2
    orch.db.mark_task_awaiting_review(t1.id, "https://github.com/org/repo/pull/10")
    orch.db.mark_task_awaiting_review(t2.id, "https://github.com/org/repo/pull/11")

    monkeypatch.setattr(orch_mod.shutil, "which", lambda name: "/usr/bin/gh" if name == "gh" else None)

    def fake_run(cmd, **kwargs):
        joined = " ".join(str(x) for x in cmd)
        if "pull/10" in joined:
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps({"state": "MERGED", "mergeCommit": {"oid": "deadbeef1234"}}),
                stderr="",
            )
        if "pull/11" in joined:
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps({"state": "CLOSED", "mergeCommit": None}),
                stderr="",
            )
        return SimpleNamespace(returncode=1, stdout="", stderr="")

    monkeypatch.setattr(orch_mod.subprocess, "run", fake_run)
    synced = orch._sync_github_prs()
    assert synced == 2

    m1 = orch.db.get_task(t1.id)
    m2 = orch.db.get_task(t2.id)
    assert m1 is not None and m1.status.value == "merged" and m1.merged_commit == "deadbeef1234"
    assert m2 is not None and m2.status.value == "cancelled"


def test_scout_timeout_guard_fingerprint_gate_and_agent_token_breakdown(tmp_path: Path) -> None:
    """Scout backs off & auto-pauses on consecutive timeouts, skips unchanged dry repos at 0 tokens, and tracks per-agent tokens."""
    import json
    from rice_paddy.config import init_repo_config, load_config
    from rice_paddy.harness import MockHarness
    from rice_paddy.orchestrator import FactoryOrchestrator

    repo = tmp_path / "scout_guard_repo"
    _make_repo(repo)
    (repo / "SPEC.md").write_text("# App Spec\nInitial MVP.\n", encoding="utf-8")
    subprocess.run(["git", "add", "SPEC.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add spec"], cwd=repo, check=True, capture_output=True)
    init_repo_config(repo, harness="mock", commands=["true"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 2
    orch = FactoryOrchestrator(repo, cfg)

    # 1. Consecutive Scout failures/timeouts: 1st sets cooldown (skips next run_once at 0 calls),
    #    2nd sets scout_status='error_paused' and halts autonomous scouting!
    calls = {"scout": 0}
    MockHarness.clear_handlers()

    def _fail_scout(prompt, sys_p, cwd, ro):
        calls["scout"] += 1
        return "timed out", 124

    MockHarness.register_handler("default", _fail_scout)
    orch.run_once()
    assert calls["scout"] == 1
    assert orch.db.get_kv("scout_consecutive_errors") == "1"
    assert orch.db.get_kv("scout_cooldown_until") != ""

    # Next run_once while in cooldown must NOT call Scout again (0 tokens!)
    orch.run_once()
    assert calls["scout"] == 1

    # Expire cooldown -> 2nd consecutive failure trips error_paused
    orch.db.set_kv("scout_cooldown_until", "")
    orch.run_once()
    assert calls["scout"] == 2
    snap = orch.db.get_state_snapshot()
    assert snap["scout_status"] == "error_paused"
    assert snap["scout_consecutive_errors"] == 2

    # Subsequent cycles stay paused at 0 Scout calls until human clears
    orch.run_once()
    assert calls["scout"] == 2

    # 2. Zero-token fingerprint gate + structured needs_human_direction handoff
    orch.db.clear_scout_pause()

    def _dry_scout(prompt, sys_p, cwd, ro):
        calls["scout"] += 1
        return json.dumps({
            "status": "needs_human_direction",
            "reason": "All MVP items are implemented; choose the next integration.",
            "suggested_directions": ["Add CSV export", "Enable Monzo OAuth"],
            "tasks": [],
        }), 0

    MockHarness.register_handler("default", _dry_scout)
    orch.run_once()
    assert calls["scout"] == 3
    snap = orch.db.get_state_snapshot()
    assert snap["scout_status"] == "needs_human_direction"
    assert "MVP items" in snap["scout_reason"]
    assert snap["scout_directions"] == ["Add CSV export", "Enable Monzo OAuth"]

    # Unchanged repo -> Scout skipped completely (0 tokens!)
    orch.run_once()
    orch.run_once()
    assert calls["scout"] == 3

    # Updating SPEC.md changes fingerprint -> Scout wakes automatically!
    (repo / "SPEC.md").write_text("# App Spec\nAdd CSV export.\n", encoding="utf-8")
    orch.run_once()
    assert calls["scout"] == 4
    MockHarness.clear_handlers()

    # 3. Accurate per-agent token breakdown (Scout, Implementer, Judge, hourly series)
    orch.db.record_usage(
        task_id="t1", role="implementer", harness="agy", model="test",
        input_tokens=40000, output_tokens=5000, cached_tokens=120000,
        cost_usd=0.25, estimated=False, duration_seconds=60.0, ok=True, rate_limited=False,
    )
    orch.db.record_usage(
        task_id="t1", role="judge", harness="agy", model="test",
        input_tokens=8000, output_tokens=1200, cached_tokens=10000,
        cost_usd=0.05, estimated=False, duration_seconds=12.0, ok=True, rate_limited=False,
    )
    tb = orch.db.query_agent_token_breakdown(window_hours=5.0, timeline_hours=12)
    by_role = {r["role"]: r for r in tb["by_role"]}
    assert by_role["scout"]["day_calls"] == 4
    assert by_role["scout"]["day_failed"] == 2
    assert by_role["implementer"]["day_tokens"] == 45000
    assert by_role["implementer"]["day_cached"] == 120000
    assert by_role["judge"]["day_tokens"] == 9200
    assert len(tb["hourly"]) == 12
    assert tb["totals"]["day_tokens"] >= 54200
