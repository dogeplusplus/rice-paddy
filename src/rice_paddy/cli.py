"""Command-line interface for onboarding, running, and monitoring any repository."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import threading
from pathlib import Path

from .budget import BudgetManager
from .config import config_path, db_path, init_repo_config, load_config, render_config_toml
from .dashboard import serve_dashboard
from .db import FactoryDB
from .desktop import (
    build_macos_dmg,
    install_linux_desktop_entry,
    install_macos_app,
    launch_desktop_app,
    update_desktop_app,
)
from .milestones import MilestoneStore
from .models import FactoryState
from .orchestrator import FactoryOrchestrator
from .profiles import PROFILES
from .readiness import run_readiness_audit
from .registry import setup_repo_for_factory
from .skills import (
    VALID_ROLES,
    discover_skills,
    get_role_skill_slugs,
    install_skills_from_source,
    scaffold_repo_skills,
)


def _detect_default_harness() -> str:
    for candidate in ("agy", "pi", "claude", "codex", "opencode"):
        if shutil.which(candidate):
            return candidate
    return "pi"


def _cmd_init(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    harness = args.harness or _detect_default_harness()
    judge_harness = args.judge_harness or harness
    res = setup_repo_for_factory(
        repo,
        harness=harness,
        judge_harness=judge_harness,
        domain_goal=args.goal,
        commands=args.check if args.check else None,
        profile=args.profile,
        create_dir=True,
        force=args.force,
    )
    cpath = Path(res["config_path"])
    cfg = load_config(repo)
    print(f"Initialized Rice Paddy for `{cfg.project.name}` (profile={cfg.project.profile})")
    if res["git_initialized"]:
        print("  Git:      initialized new git repository")
    if res["initial_commit_created"]:
        print("  Commit:   created initial HEAD commit for worktree support")
    print(f"  Config:   {cpath}")
    print(f"  State DB: {db_path(repo)}")
    print(f"  Harness:  implementer={cfg.team.implementer.harness}, judge={cfg.team.judge.harness}")
    print(f"  Merge:    strategy={cfg.merge.strategy}, workers={cfg.team.parallel_workers}")
    print(f"  Checks:   {cfg.verification.commands or ['(none detected — edit config.toml)']}")
    if cfg.metrics.enabled:
        print(f"  Metrics:  enabled (set [metrics] command & metric_name in config.toml)")
    print(f"\nNext steps:")
    print(f"  1. Verify setup:  rice-paddy doctor --repo {repo}")
    print(f"  2. Start factory: rice-paddy up --repo {repo}")
    return 0


def _cmd_profiles(_args: argparse.Namespace) -> int:
    print("Available engineering discipline profiles (`rice-paddy init --profile <name>`):\n")
    for name, prof in PROFILES.items():
        gates = []
        if prof.enable_visual:
            gates.append("visual-eval")
        if prof.enable_metrics:
            gates.append(f"metric-ratchet({prof.default_metric_direction})")
        if prof.merge_strategy == "pr_only":
            gates.append("pr-only")
        gate_str = f" [{', '.join(gates)}]" if gates else ""
        print(f"  {name:<12} {prof.title}{gate_str}")
        print(f"               {prof.description}")
    return 0


def _cmd_doctor(args: argparse.Namespace) -> int:
    orch = FactoryOrchestrator(Path(args.repo))
    report = orch.doctor()
    for c in report["checks"]:
        icon = "PASS" if c["ok"] else "FAIL"
        print(f"[{icon}] {c['name']}: {c['detail']}")
    return 0 if report["ok"] else 1


def _cmd_check(args: argparse.Namespace) -> int:
    report = run_readiness_audit(Path(args.repo), run_baseline=bool(args.run))
    if args.json:
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1
    print(f"Rice Paddy Readiness Check ({report['passed']}/{report['total']} passed):\n")
    for row in report["rows"]:
        icon = "PASS" if row["status"] == "pass" else ("NOTE" if row["status"] == "answered" else "FAIL")
        print(f"  [{icon}] ({row['station']:<5}) {row['id']:<22} {row['detail']}")
    return 0 if report["ok"] else 1


def _cmd_answer(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    db = FactoryDB(db_path(repo))
    task = db.answer_task_question(args.task_id, args.answer)
    if task is None:
        print(f"Task `{args.task_id}` not found.", file=sys.stderr)
        return 1
    db.log_event("human_answer", f"Answered {task.id}: {args.answer[:140]}")
    print(f"Recorded answer for {task.id} ({task.title}) and re-queued it.")
    return 0


def _cmd_enqueue(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    cfg = load_config(repo)
    db = FactoryDB(db_path(repo))
    criteria = args.criteria or ["All deterministic verification checks pass."]
    task = db.enqueue_task(
        title=args.title,
        description=args.description or args.title,
        acceptance_criteria=criteria,
        contract_checks=args.contract or [],
        scope_files=args.scope or [],
        priority=args.priority,
        source="human",
        max_attempts=cfg.team.max_attempts_per_task,
        deduplicate=not args.allow_duplicate,
    )
    if task is None:
        print("Skipped: a matching task already exists (use --allow-duplicate to override).")
        return 1
    print(f"Enqueued {task.id} (priority={task.priority}): {task.title}")
    return 0


def _cmd_milestone(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    store = MilestoneStore(repo)
    if args.ms_action == "list":
        items = store.list_milestones()
        if not items:
            print('No milestones defined yet. Add one with: rice-paddy milestone add "..." --priority P0')
            return 0
        for m in items:
            mark = "✓" if m.status == "done" else "○"
            print(f"  {mark} [{m.priority}] {m.id} — {m.title} ({m.status})")
        return 0
    if args.ms_action == "add":
        m = store.add(
            title=args.title,
            priority=args.priority,
            acceptance_criteria=args.criteria or [],
            scenario_ref=args.scenario or "",
        )
        print(f"Added milestone {m.id} [{m.priority}]: {m.title}")
        return 0
    if args.ms_action == "done":
        m = store.mark_done(args.milestone_id)
        if m is None:
            print(f"Milestone `{args.milestone_id}` not found.")
            return 1
        print(f"Marked milestone {m.id} done: {m.title}")
        return 0
    return 1


def _cmd_scale(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    cfg = load_config(repo)
    presets = {
        "lean": (1, 1),
        "fast": (2, 1),
        "turbo": (3, 2),
    }
    if args.preset:
        w, r = presets[args.preset]
    else:
        w = args.workers if args.workers is not None else cfg.team.parallel_workers
        r = args.reviewers if args.reviewers is not None else cfg.team.judge_reviewers
    cfg.team.parallel_workers = max(1, min(6, int(w)))
    cfg.team.judge_reviewers = max(1, min(2, int(r)))
    cfg.team.mode = "scaled" if (cfg.team.parallel_workers > 1 or cfg.team.judge_reviewers > 1) else "lean"
    cfg.team.second_judge_on_scaled = cfg.team.judge_reviewers >= 2
    cpath = config_path(repo)
    tmp = cpath.with_suffix(".toml.tmp")
    tmp.write_text(render_config_toml(cfg), encoding="utf-8")
    tmp.replace(cpath)
    db = FactoryDB(db_path(repo))
    db.log_event(
        "scale",
        f"Scaled team to {cfg.team.parallel_workers} worker(s), {cfg.team.judge_reviewers} reviewer(s) (mode={cfg.team.mode}) — active next cycle",
    )
    print(
        f"Scaled `{cfg.project.name}` -> mode={cfg.team.mode}, "
        f"parallel_workers={cfg.team.parallel_workers}, judge_reviewers={cfg.team.judge_reviewers} "
        "(hot-reloads next cycle)"
    )
    return 0


def _cmd_retry(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    db = FactoryDB(db_path(repo))
    task = db.requeue_task_with_feedback(args.task_id, args.feedback or "")
    if task is None:
        print(f"Task not found: {args.task_id}", file=sys.stderr)
        return 1
    db.set_kv("consecutive_failures", "0")
    if db.get_kv("factory_state") == FactoryState.CIRCUIT_OPEN.value:
        db.set_kv("factory_state", FactoryState.IDLE.value)
    db.log_event("human_retry", f"Re-queued {task.id} via CLI")
    print(f"Sent {task.id} back to Implementer (status=queued, attempts=0).")
    return 0


def _cmd_ask(args: argparse.Namespace) -> int:
    orch = FactoryOrchestrator(Path(args.repo))
    result = orch.intake(args.message)
    print(result["reply"])
    if result["enqueued_ids"]:
        print(f"Queued tasks: {', '.join(result['enqueued_ids'])}")
    if result["spec_updated"]:
        print("Updated SPEC.md with durable owner notes (commit SPEC.md when ready).")
    return 0 if result["ok"] else 1


def _cmd_run(args: argparse.Namespace) -> int:
    orch = FactoryOrchestrator(Path(args.repo))
    results = orch.run_daemon(max_cycles=args.cycles)
    print(json.dumps(results, indent=2))
    return 0


def _cmd_daemon(args: argparse.Namespace) -> int:
    orch = FactoryOrchestrator(Path(args.repo))
    print(f"Starting Rice Paddy daemon for {orch.repo_path} (Ctrl+C to stop)...")
    try:
        orch.run_daemon(max_cycles=None)
    except KeyboardInterrupt:
        print("\nStopped.")
    return 0


def _cmd_up(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    orch = FactoryOrchestrator(repo)
    if not args.no_daemon:
        t = threading.Thread(target=orch.run_daemon, kwargs={"max_cycles": None}, daemon=True)
        t.start()
        print(f"Factory daemon started in background for {repo}")
    serve_dashboard(repo, host=args.host, port=args.port)
    return 0


def _cmd_dashboard(args: argparse.Namespace) -> int:
    serve_dashboard(Path(args.repo).resolve(), host=args.host, port=args.port)
    return 0


def _cmd_status(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    cfg = load_config(repo)
    db = FactoryDB(db_path(repo))
    budget = BudgetManager(db, cfg.budget).snapshot()
    state = db.get_state_snapshot()
    out = {
        "project": cfg.project.name,
        "repo": str(repo),
        "state": state,
        "budget": budget.to_dict(),
    }
    print(json.dumps(out, indent=2))
    return 0


def _cmd_skills(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    action = args.skills_action

    if action == "init":
        created = scaffold_repo_skills(repo)
        if not created:
            print("Repo skills `design-principles` and `project-goals` already exist.")
        else:
            for p in created:
                print(f"Created {p}")
        return 0

    try:
        cfg = load_config(repo)
    except FileNotFoundError:
        from .config import FactoryConfig
        cfg = FactoryConfig()

    if action == "list":
        registry = discover_skills(repo, cfg.skills)
        role_map = {r: get_role_skill_slugs(cfg.skills, r) for r in VALID_ROLES}
        if args.json:
            print(
                json.dumps(
                    {
                        "enabled": cfg.skills.enabled,
                        "roles": role_map,
                        "skills": [sk.to_dict() for sk in registry.values()],
                    },
                    indent=2,
                )
            )
            return 0
        print(f"Skills enabled: {cfg.skills.enabled} ({len(registry)} discovered)")
        for slug, sk in sorted(registry.items()):
            equipped_on = [r for r, lst in role_map.items() if slug in lst]
            eq_str = ", ".join(equipped_on) if equipped_on else "(unequipped)"
            check_str = f" | check: {sk.check}" if sk.check else ""
            print(f"  - {slug:24s} [{sk.origin:7s} | {sk.load:9s}] roles={eq_str}{check_str}")
            print(f"      {sk.description}")
        return 0

    if action == "add":
        installed = install_skills_from_source(
            repo, args.source, global_install=bool(args.global_install)
        )
        print(f"Installed {len(installed)} skill(s): {', '.join(installed)}")
        if args.role:
            cpath = config_path(repo)
            if cpath.exists():
                cfg = load_config(repo)
                for r in args.role:
                    rkey = r.lower().strip()
                    if rkey not in VALID_ROLES:
                        print(f"Warning: unknown role '{rkey}' skipped.", file=sys.stderr)
                        continue
                    cur = list(cfg.skills.roles.get(rkey, []))
                    for slug in installed:
                        if slug not in cur:
                            cur.append(slug)
                    cfg.skills.roles[rkey] = cur
                cpath.write_text(render_config_toml(cfg), encoding="utf-8")
                print(f"Equipped on {', '.join(args.role)} in {cpath}")
        return 0

    if action == "equip":
        cpath = config_path(repo)
        if not cpath.exists():
            print(f"Error: No factory config found at {cpath}.", file=sys.stderr)
            return 1
        cfg = load_config(repo)
        slug = args.slug.strip().lower()
        rkey = args.role.strip().lower()
        if rkey not in VALID_ROLES:
            print(f"Error: role must be one of {', '.join(VALID_ROLES)}", file=sys.stderr)
            return 1
        cur = list(cfg.skills.roles.get(rkey, []))
        if args.remove:
            cur = [s for s in cur if s != slug]
            verb = "Unequipped"
        else:
            if slug not in cur:
                cur.append(slug)
            verb = "Equipped"
        cfg.skills.roles[rkey] = cur
        cpath.write_text(render_config_toml(cfg), encoding="utf-8")
        print(f"{verb} `{slug}` on `{rkey}` ({len(cur)} skill(s) equipped).")
        return 0

    return 1


def _cmd_app(args: argparse.Namespace) -> int:
    action = getattr(args, "app_action", None) or "launch"
    if action == "install":
        if sys.platform.startswith("linux"):
            res = install_linux_desktop_entry()
            print(f"Installed Rice Paddy Linux desktop entry at: {res['desktop_file']}")
            print(f"Launcher: {res['launcher_path']}")
            return 0
        target = Path(args.dir).expanduser().resolve() if getattr(args, "dir", None) else None
        standalone = bool(getattr(args, "standalone", False))
        res = install_macos_app(target, standalone=standalone)
        print(f"Installed Rice Paddy desktop app at: {res['app_path']}")
        if standalone:
            print(f"Self-contained bundle (v{res['version']}); portable across Macs.")
        else:
            print(f"Runs live from: {res['source_dir']} (update anytime with `git pull` or `rice-paddy app update`)")
        return 0
    if action == "dmg":
        out_dir = Path(args.out).expanduser().resolve() if getattr(args, "out", None) else None
        res = build_macos_dmg(out_dir)
        if not res.get("ok"):
            print(f"DMG build failed: {res.get('error')}", file=sys.stderr)
            return 1
        mb = res["size_bytes"] / (1024 * 1024)
        print(f"Built verified macOS DMG: {res['dmg_path']} ({mb:.2f} MB)")
        return 0
    if action == "update":
        res = update_desktop_app()
        if not res.get("ok"):
            print(f"Update failed: {res.get('error')}", file=sys.stderr)
            return 1
        print(res.get("summary", "Updated."))
        return 0
    repo = Path(args.repo).expanduser().resolve() if getattr(args, "repo", None) else None
    return launch_desktop_app(repo, preferred_port=int(getattr(args, "port", 8765)))


def _cmd_control(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    db = FactoryDB(db_path(repo))
    if args.command == "pause":
        db.set_kv("factory_state", FactoryState.PAUSED.value)
        db.log_event("control", "Factory paused via CLI")
        print("Factory paused.")
    elif args.command == "resume":
        db.set_kv("factory_state", FactoryState.IDLE.value)
        db.set_kv("cooldown_until", "")
        db.log_event("control", "Factory resumed via CLI")
        print("Factory resumed.")
    elif args.command == "reset":
        db.set_kv("factory_state", FactoryState.IDLE.value)
        db.set_kv("consecutive_failures", "0")
        db.set_kv("cooldown_until", "")
        db.log_event("control", "Circuit breaker and cooldown reset via CLI")
        print("Circuit breaker and cooldown reset.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="rice-paddy",
        description="Autonomous, budget-aware, deterministically verified Rice Paddy.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Initialize factory config & state for any git repo")
    p_init.add_argument("repo", nargs="?", default=".", help="Path to target git repository")
    p_init.add_argument("--harness", default="", help="CLI harness (pi, claude, codex, opencode, mock)")
    p_init.add_argument("--judge-harness", default="", help="Optional separate harness for Blind Judge")
    p_init.add_argument("--goal", default=None, help="Short domain goal for Scout & Implementer")
    p_init.add_argument(
        "--profile",
        default="auto",
        help="Engineering discipline profile (auto, web, ai-research, ml-eng, kernel, data-eng, mlops, infra, general)",
    )
    p_init.add_argument("--check", action="append", help="Deterministic verification command (repeatable)")
    p_init.add_argument("--force", action="store_true", help="Overwrite existing .factory/config.toml")
    p_init.set_defaults(func=_cmd_init)

    p_prof = sub.add_parser("profiles", help="List built-in engineering discipline profiles")
    p_prof.set_defaults(func=_cmd_profiles)

    p_doc = sub.add_parser("doctor", help="Run preflight checks and seed monotonic test ratchet")
    p_doc.add_argument("--repo", default=".", help="Path to target git repository")
    p_doc.set_defaults(func=_cmd_doctor)

    p_enq = sub.add_parser("enqueue", help="Add a task to the factory backlog")
    p_enq.add_argument("title", help="Short imperative task title")
    p_enq.add_argument("--repo", default=".", help="Path to target git repository")
    p_enq.add_argument("-d", "--description", default="", help="Detailed task description")
    p_enq.add_argument("-c", "--criteria", action="append", help="Acceptance criterion (repeatable)")
    p_enq.add_argument("--contract", action="append", help="Holdout shell/test contract check (repeatable)")
    p_enq.add_argument("-s", "--scope", action="append", help="Target file path (repeatable)")
    p_enq.add_argument("-p", "--priority", type=int, default=80, help="Priority 1-100 (default 80)")
    p_enq.add_argument("--allow-duplicate", action="store_true")
    p_enq.set_defaults(func=_cmd_enqueue)

    p_scale = sub.add_parser("scale", help="Scale parallel workers and Blind Judge reviewers (hot-reloads next cycle)")
    p_scale.add_argument("--repo", default=".", help="Path to target git repository")
    p_scale.add_argument("--preset", choices=["lean", "fast", "turbo"], default=None, help="Quick preset: lean (1w/1j), fast (2w/1j), turbo (3w/2j)")
    p_scale.add_argument("-w", "--workers", type=int, default=None, help="Parallel implementer workers (1-6)")
    p_scale.add_argument("-r", "--reviewers", type=int, default=None, help="Independent Blind Judge reviewers (1-2)")
    p_scale.set_defaults(func=_cmd_scale)

    p_ms = sub.add_parser("milestone", help="Manage P0/P1 user-facing milestones that gate Scout")
    ms_sub = p_ms.add_subparsers(dest="ms_action", required=True)
    p_ms_list = ms_sub.add_parser("list", help="List milestones")
    p_ms_list.add_argument("--repo", default=".")
    p_ms_list.set_defaults(func=_cmd_milestone)
    p_ms_add = ms_sub.add_parser("add", help="Add a P0/P1 user-facing milestone")
    p_ms_add.add_argument("title", help="User-facing vertical-slice milestone title")
    p_ms_add.add_argument("--priority", default="P0", choices=["P0", "P1", "P2"])
    p_ms_add.add_argument("-c", "--criteria", action="append", help="Acceptance criterion (repeatable)")
    p_ms_add.add_argument("--scenario", default="", help="Optional holdout scenario filename in .factory/scenarios/")
    p_ms_add.add_argument("--repo", default=".")
    p_ms_add.set_defaults(func=_cmd_milestone)
    p_ms_done = ms_sub.add_parser("done", help="Mark a milestone done")
    p_ms_done.add_argument("milestone_id", help="Milestone ID (e.g. ms-a1b2c3)")
    p_ms_done.add_argument("--repo", default=".")
    p_ms_done.set_defaults(func=_cmd_milestone)

    p_retry = sub.add_parser("retry", help="Send a failed or awaiting_review task back to the Implementer")
    p_retry.add_argument("task_id", help="Task ID (e.g. task-6084210b)")
    p_retry.add_argument("-f", "--feedback", default="", help="Optional feedback/instructions for the Implementer")
    p_retry.add_argument("--repo", default=".", help="Path to target git repository")
    p_retry.set_defaults(func=_cmd_retry)

    p_check = sub.add_parser("check", help="Run the 8-row repository readiness audit before launching agents")
    p_check.add_argument("--repo", default=".", help="Path to target git repository")
    p_check.add_argument("--run", action="store_true", help="Also execute verification commands in a clean HEAD worktree")
    p_check.add_argument("--json", action="store_true", help="Output JSON report")
    p_check.set_defaults(func=_cmd_check)

    p_ans = sub.add_parser("answer", help="Answer a clarifying question on an awaiting_answer task and resume it")
    p_ans.add_argument("task_id", help="Task ID waiting for an answer")
    p_ans.add_argument("answer", help="Your decision/answer for the Implementer")
    p_ans.add_argument("--repo", default=".", help="Path to target git repository")
    p_ans.set_defaults(func=_cmd_answer)

    p_ask = sub.add_parser("ask", help="Talk to the Supervisor agent to turn rough ideas into tasks & SPEC notes")
    p_ask.add_argument("message", help="Natural-language requirement, idea, or feedback")
    p_ask.add_argument("--repo", default=".", help="Path to target git repository")
    p_ask.set_defaults(func=_cmd_ask)

    p_run = sub.add_parser("run", help="Run N bounded factory cycles and exit")
    p_run.add_argument("--repo", default=".", help="Path to target git repository")
    p_run.add_argument("--cycles", type=int, default=1, help="Number of cycles to execute")
    p_run.set_defaults(func=_cmd_run)

    p_daemon = sub.add_parser("daemon", help="Run the factory loop continuously")
    p_daemon.add_argument("--repo", default=".", help="Path to target git repository")
    p_daemon.set_defaults(func=_cmd_daemon)

    p_up = sub.add_parser("up", help="Start both the factory daemon and monitoring dashboard")
    p_up.add_argument("repo", nargs="?", default=".", help="Path to target git repository")
    p_up.add_argument("--host", default="127.0.0.1")
    p_up.add_argument("--port", type=int, default=8765)
    p_up.add_argument("--no-daemon", action="store_true", help="Only start dashboard")
    p_up.set_defaults(func=_cmd_up)

    p_dash = sub.add_parser("dashboard", help="Run the lightweight monitoring web app")
    p_dash.add_argument("--repo", default=".", help="Path to target git repository")
    p_dash.add_argument("--host", default="127.0.0.1")
    p_dash.add_argument("--port", type=int, default=8765)
    p_dash.set_defaults(func=_cmd_dashboard)

    p_app = sub.add_parser("app", help="Launch, install, update, or package (.dmg) the Rice Paddy desktop app")
    p_app.add_argument("app_action", nargs="?", choices=["launch", "install", "update", "dmg"], default="launch", help="launch (default), install (macOS .app or Linux .desktop entry), update, or dmg (macOS .dmg installer)")
    p_app.add_argument("--repo", default=None, help="Optional initial repository to open")
    p_app.add_argument("--port", type=int, default=8765, help="Preferred local port")
    p_app.add_argument("--dir", default=None, help="Target Applications directory for `install`")
    p_app.add_argument("--standalone", action="store_true", help="Embed self-contained app payload inside `Rice Paddy.app` during `install`")
    p_app.add_argument("--out", default=None, help="Output directory for `dmg` (default: dist/)")
    p_app.set_defaults(func=_cmd_app)

    p_stat = sub.add_parser("status", help="Print JSON factory status and budget snapshot")
    p_stat.add_argument("--repo", default=".", help="Path to target git repository")
    p_stat.set_defaults(func=_cmd_status)

    p_skills = sub.add_parser("skills", help="List, scaffold, install, and equip Agent Skills (SKILL.md)")
    sk_sub = p_skills.add_subparsers(dest="skills_action", required=True)

    p_sk_list = sk_sub.add_parser("list", help="List discovered skills and role bindings")
    p_sk_list.add_argument("--repo", default=".", help="Path to target git repository")
    p_sk_list.add_argument("--json", action="store_true", help="Output JSON")
    p_sk_list.set_defaults(func=_cmd_skills)

    p_sk_init = sk_sub.add_parser("init", help="Scaffold editable repo design-principles & project-goals SKILL.md files")
    p_sk_init.add_argument("--repo", default=".", help="Path to target git repository")
    p_sk_init.set_defaults(func=_cmd_skills)

    p_sk_add = sk_sub.add_parser("add", help="Install SKILL.md folder(s) from a local path or git URL")
    p_sk_add.add_argument("source", help="Local skill path or git repository URL")
    p_sk_add.add_argument("--role", action="append", default=[], help="Equip installed skill(s) onto role (repeatable)")
    p_sk_add.add_argument("--global", dest="global_install", action="store_true", help="Install into ~/.rice-paddy/skills")
    p_sk_add.add_argument("--repo", default=".", help="Path to target git repository")
    p_sk_add.set_defaults(func=_cmd_skills)

    p_sk_eq = sk_sub.add_parser("equip", help="Equip or unequip a skill on an agent role")
    p_sk_eq.add_argument("slug", help="Skill slug")
    p_sk_eq.add_argument("--role", required=True, choices=list(VALID_ROLES), help="Target agent role")
    p_sk_eq.add_argument("--remove", action="store_true", help="Remove skill from role")
    p_sk_eq.add_argument("--repo", default=".", help="Path to target git repository")
    p_sk_eq.set_defaults(func=_cmd_skills)

    for ctrl in ("pause", "resume", "reset"):
        p_ctrl = sub.add_parser(ctrl, help=f"{ctrl.capitalize()} the factory")
        p_ctrl.add_argument("--repo", default=".", help="Path to target git repository")
        p_ctrl.set_defaults(func=_cmd_control)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
