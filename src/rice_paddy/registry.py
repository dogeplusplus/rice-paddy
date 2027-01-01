"""Multi-repo registry, bulletproof new-repo setup, and managed daemon pool.

Stores registered repositories in `~/.rice-paddy/registry.json` so the Rice Paddy
desktop app and dashboard can seamlessly switch between projects and onboard
brand-new repositories with zero manual terminal setup.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .config import (
    config_path,
    db_path,
    detect_verification_commands,
    init_repo_config,
    load_config,
    paddy_dir,
)
from .db import FactoryDB
from .models import FactoryState, TaskStatus
from .orchestrator import FactoryOrchestrator
from .profiles import detect_profile, get_profile
from .readiness import run_readiness_audit
from .skills import scaffold_repo_skills

REGISTRY_PATH = Path.home() / ".rice-paddy" / "registry.json"


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _detect_default_harness() -> str:
    for candidate in ("agy", "pi", "claude", "codex", "opencode"):
        if shutil.which(candidate):
            return candidate
    return "pi"


def _has_git_head(repo: Path) -> bool:
    res = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    return res.returncode == 0


def _ensure_gitignore_entry(repo: Path, entry: str = ".rice-paddy/") -> bool:
    gitignore = repo / ".gitignore"
    if gitignore.exists():
        content = gitignore.read_text(encoding="utf-8", errors="ignore")
        if entry in content:
            return False
        with gitignore.open("a", encoding="utf-8") as fh:
            if content and not content.endswith("\n"):
                fh.write("\n")
            fh.write(f"{entry}\n")
        return True
    gitignore.write_text(f"{entry}\n", encoding="utf-8")
    return True


def default_projects_dir(registry_file: Path | None = None) -> Path:
    """Return the user's preferred root projects directory, falling back across common dev folders."""
    reg = load_registry(registry_file)
    raw = str(reg.get("projects_dir") or "").strip()
    if raw:
        p = Path(raw).expanduser().resolve()
        if p.is_dir():
            return p
    home = Path.home()
    for name in ("github", "Projects", "Developer", "code", "src", "workspace"):
        cand = home / name
        if cand.is_dir():
            return cand
    return home


def load_registry(registry_file: Path | None = None) -> dict[str, Any]:
    rf = registry_file or REGISTRY_PATH
    if not rf.is_file():
        return {"active_repo": "", "projects_dir": "", "repos": []}
    try:
        data = json.loads(rf.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {"active_repo": "", "projects_dir": "", "repos": []}
        repos = data.get("repos") if isinstance(data.get("repos"), list) else []
        cleaned: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in repos:
            if not isinstance(item, dict) or not item.get("path"):
                continue
            p = str(Path(str(item["path"])).expanduser().resolve())
            if p in seen:
                continue
            seen.add(p)
            cleaned.append(
                {
                    "path": p,
                    "name": str(item.get("name") or Path(p).name),
                    "last_opened": str(item.get("last_opened") or ""),
                }
            )
        active = str(data.get("active_repo") or "")
        if active:
            active = str(Path(active).expanduser().resolve())
        return {
            "active_repo": active,
            "projects_dir": str(data.get("projects_dir") or ""),
            "repos": cleaned,
        }
    except (OSError, json.JSONDecodeError):
        return {"active_repo": "", "projects_dir": "", "repos": []}


def save_registry(data: dict[str, Any], registry_file: Path | None = None) -> None:
    rf = registry_file or REGISTRY_PATH
    rf.parent.mkdir(parents=True, exist_ok=True)
    rf.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def register_repo(
    repo_path: Path,
    *,
    set_active: bool = True,
    registry_file: Path | None = None,
) -> dict[str, Any]:
    resolved = str(repo_path.expanduser().resolve())
    reg = load_registry(registry_file)
    now = _utc_now()
    found = False
    for item in reg["repos"]:
        if item["path"] == resolved:
            item["name"] = Path(resolved).name
            item["last_opened"] = now
            found = True
            break
    if not found:
        reg["repos"].insert(
            0,
            {
                "path": resolved,
                "name": Path(resolved).name,
                "last_opened": now,
            },
        )
    if set_active or not reg.get("active_repo"):
        reg["active_repo"] = resolved
    save_registry(reg, registry_file)
    return reg


def unregister_repo(
    repo_path: Path,
    *,
    registry_file: Path | None = None,
) -> dict[str, Any]:
    resolved = str(repo_path.expanduser().resolve())
    reg = load_registry(registry_file)
    reg["repos"] = [r for r in reg["repos"] if r["path"] != resolved]
    if reg.get("active_repo") == resolved:
        reg["active_repo"] = reg["repos"][0]["path"] if reg["repos"] else ""
    save_registry(reg, registry_file)
    return reg


def inspect_repo_candidate(repo_path: Path) -> dict[str, Any]:
    """Inspect any local directory to pre-fill the New Repo Setup Wizard safely."""
    p = repo_path.expanduser().resolve()
    exists = p.exists() and p.is_dir()
    if not exists:
        return {
            "path": str(p),
            "name": p.name,
            "exists": False,
            "is_git": False,
            "has_head": False,
            "has_config": False,
            "detected_profile": "general",
            "detected_harness": _detect_default_harness(),
            "detected_commands": [],
            "default_goal": get_profile("general").default_goal,
        }
    is_git = (p / ".git").exists()
    has_head = _has_git_head(p) if is_git else False
    has_config = config_path(p).is_file()
    prof_name = detect_profile(p)
    prof = get_profile(prof_name)
    detected_cmds = detect_verification_commands(p)
    return {
        "path": str(p),
        "name": p.name,
        "exists": True,
        "is_git": is_git,
        "has_head": has_head,
        "has_config": has_config,
        "detected_profile": prof_name,
        "detected_harness": _detect_default_harness(),
        "detected_commands": detected_cmds,
        "default_goal": prof.default_goal,
    }


def setup_repo_for_factory(
    repo_path: Path,
    *,
    harness: str | None = None,
    judge_harness: str | None = None,
    domain_goal: str | None = None,
    commands: list[str] | None = None,
    profile: str | None = None,
    spec_text: str | None = None,
    scaffold_skills: bool = True,
    create_dir: bool = False,
    force: bool = False,
    registry_file: Path | None = None,
) -> dict[str, Any]:
    """Bulletproof one-shot setup for any new or existing repository.

    Handles brand-new directories, uninitialized git repos, empty repos with no
    HEAD commit (so `git worktree add` never fails), `.gitignore`, `config.toml`,
    `state.db`, starter skills, optional `SPEC.md`, and readiness audit.
    """
    repo = repo_path.expanduser().resolve()
    if not repo.exists():
        if create_dir:
            repo.mkdir(parents=True, exist_ok=True)
        else:
            raise FileNotFoundError(f"Directory does not exist: {repo}")
    if not repo.is_dir():
        raise NotADirectoryError(f"Path is not a directory: {repo}")

    git_initialized = False
    initial_commit_created = False

    # 1. Initialize git repository cleanly if missing
    if not (repo / ".git").exists():
        init_res = subprocess.run(
            ["git", "init", "-b", "main"],
            cwd=repo,
            capture_output=True,
            text=True,
            check=False,
        )
        if init_res.returncode != 0:
            # Fallback for older git without `-b`
            subprocess.run(["git", "init"], cwd=repo, capture_output=True, text=True, check=True)
        git_initialized = True

    # 2. Ensure `.rice-paddy/` is ignored before any initial commit
    _ensure_gitignore_entry(repo, ".rice-paddy/")

    # 3. Optional starter SPEC.md for brand-new repos
    if spec_text and spec_text.strip() and not (repo / "SPEC.md").exists():
        (repo / "SPEC.md").write_text(spec_text.strip() + "\n", encoding="utf-8")

    # 4. Ensure at least one commit exists on HEAD so git worktrees never fail!
    if not _has_git_head(repo):
        # Set local git identity only if neither local nor global identity is configured
        name_chk = subprocess.run(
            ["git", "config", "user.name"], cwd=repo, capture_output=True, text=True, check=False
        )
        email_chk = subprocess.run(
            ["git", "config", "user.email"], cwd=repo, capture_output=True, text=True, check=False
        )
        if not name_chk.stdout.strip():
            subprocess.run(["git", "config", "user.name", "Rice Paddy"], cwd=repo, check=True)
        if not email_chk.stdout.strip():
            subprocess.run(
                ["git", "config", "user.email", "rice-paddy@local"], cwd=repo, check=True
            )
        add_targets = [".gitignore"]
        if (repo / "SPEC.md").exists():
            add_targets.append("SPEC.md")
        if (repo / "README.md").exists():
            add_targets.append("README.md")
        subprocess.run(["git", "add", *add_targets], cwd=repo, check=True)
        commit_res = subprocess.run(
            ["git", "commit", "-m", "chore: initialize repository for Rice Paddy"],
            cwd=repo,
            capture_output=True,
            text=True,
            check=False,
        )
        if commit_res.returncode == 0:
            initial_commit_created = True

    # 5. Resolve safe commands: if user didn't pass commands and repo has no test/build files yet,
    #    use [] rather than a profile command whose binary/tests don't exist yet!
    eff_harness = (harness or "").strip().lower() or _detect_default_harness()
    eff_judge = (judge_harness or "").strip().lower() or eff_harness
    eff_profile = (profile or "auto").strip().lower()
    if commands is not None:
        eff_commands = [str(c).strip() for c in commands if str(c).strip()]
    else:
        eff_commands = detect_verification_commands(repo)

    cpath = init_repo_config(
        repo,
        harness=eff_harness,
        judge_harness=eff_judge,
        domain_goal=(domain_goal or "").strip() or None,
        commands=eff_commands,
        profile=eff_profile,
        force=force,
    )

    # 6. Initialize state.db immediately so dashboard/status never hits missing tables
    paddy_dir(repo).mkdir(parents=True, exist_ok=True)
    db = FactoryDB(db_path(repo))
    db.log_event(
        "repo_setup",
        f"Initialized Rice Paddy for {repo.name} (harness={eff_harness}, profile={eff_profile}).",
    )

    # 7. Scaffold repo-local editable design-principles & project-goals skills
    created_skills: list[str] = []
    if scaffold_skills:
        created_skills = [str(p) for p in scaffold_repo_skills(repo)]

    # 8. Register & activate repo
    register_repo(repo, set_active=True, registry_file=registry_file)

    # 9. Run fast readiness audit
    audit = run_readiness_audit(repo, run_baseline=False)

    return {
        "ok": True,
        "path": str(repo),
        "name": repo.name,
        "config_path": str(cpath),
        "git_initialized": git_initialized,
        "initial_commit_created": initial_commit_created,
        "created_skills": created_skills,
        "readiness": audit,
    }


def summarize_registered_repos(
    *,
    active_repo: Path | None = None,
    daemon_pool: DaemonPool | None = None,
    registry_file: Path | None = None,
    scan_projects_dir: bool = True,
) -> list[dict[str, Any]]:
    """Return enriched repo cards for the topbar Repo Switcher.

    Also auto-discovers already-initialized repos inside `default_projects_dir()`
    (e.g. `~/github`) so users can switch to them in 1 click without re-running setup.
    """
    reg = load_registry(registry_file)
    active_str = str(active_repo.resolve()) if active_repo else reg.get("active_repo", "")
    entries: list[dict[str, Any]] = list(reg["repos"])
    seen = {e["path"] for e in entries}

    if scan_projects_dir:
        pdir = default_projects_dir(registry_file)
        if pdir.is_dir():
            try:
                for child in sorted(pdir.iterdir()):
                    if not child.is_dir() or child.name.startswith("."):
                        continue
                    cstr = str(child.resolve())
                    if cstr in seen:
                        continue
                    if config_path(child).is_file():
                        entries.append({"path": cstr, "name": child.name, "last_opened": ""})
                        seen.add(cstr)
            except OSError:
                pass

    items: list[dict[str, Any]] = []
    for entry in entries:
        p = Path(entry["path"])
        exists = p.is_dir()
        initialized = exists and config_path(p).is_file()
        f_state = "uninitialized"
        queued = 0
        if initialized:
            try:
                db = FactoryDB(db_path(p))
                f_state = db.get_kv("factory_state", FactoryState.IDLE.value)
                queued = len(db.list_tasks(status=TaskStatus.QUEUED))
            except Exception:
                f_state = "idle"
        items.append(
            {
                "path": entry["path"],
                "name": entry.get("name") or p.name,
                "exists": exists,
                "initialized": initialized,
                "active": entry["path"] == active_str,
                "state": f_state,
                "queued": queued,
                "daemon_running": bool(daemon_pool and daemon_pool.is_running(p)),
                "last_opened": entry.get("last_opened", ""),
            }
        )
    return items


class DaemonPool:
    """Manages per-repo background `FactoryOrchestrator` daemon threads cleanly."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[FactoryOrchestrator, threading.Thread]] = {}

    def is_running(self, repo_path: Path) -> bool:
        key = str(repo_path.resolve())
        with self._lock:
            pair = self._entries.get(key)
            return bool(pair and pair[1].is_alive())

    def start(self, repo_path: Path) -> bool:
        key = str(repo_path.resolve())
        with self._lock:
            existing = self._entries.get(key)
            if existing and existing[1].is_alive():
                return False
            # Ensure factory state is unpaused when explicitly started
            cfg = load_config(repo_path)
            db = FactoryDB(db_path(repo_path))
            if db.get_kv("factory_state", FactoryState.IDLE.value) == FactoryState.PAUSED.value:
                db.set_kv("factory_state", FactoryState.IDLE.value)
            orch = FactoryOrchestrator(repo_path)
            t = threading.Thread(
                target=orch.run_daemon,
                name=f"paddy-daemon-{cfg.project.name}",
                daemon=True,
            )
            self._entries[key] = (orch, t)
            t.start()
            return True

    def stop(self, repo_path: Path) -> bool:
        key = str(repo_path.resolve())
        with self._lock:
            pair = self._entries.pop(key, None)
        if pair:
            orch, _ = pair
            orch.request_stop()
        try:
            db = FactoryDB(db_path(repo_path))
            db.set_kv("factory_state", FactoryState.PAUSED.value)
            db.set_kv("active_task_id", "")
            db.set_kv("active_phase", "")
        except Exception:
            pass
        return bool(pair)

    def stop_all(self) -> None:
        with self._lock:
            items = list(self._entries.items())
            self._entries.clear()
        for _, (orch, _) in items:
            orch.request_stop()


def query_usage_timeseries(
    *,
    scope: str = "global",
    range_key: str = "7d",
    active_repo: Path | None = None,
    registry_file: Path | None = None,
) -> dict[str, Any]:
    """Aggregate token usage time-series globally across all repos or for one project.

    Supports `range_key` in ("24h", "7d", "30d") and `scope` in ("global", "project").
    """
    eff_reg = registry_file or REGISTRY_PATH
    eff_scope = "project" if str(scope).lower().strip() == "project" else "global"
    eff_range = str(range_key).lower().strip()
    if eff_range not in ("24h", "7d", "30d"):
        eff_range = "7d"

    now = datetime.now(timezone.utc)
    buckets: dict[str, dict[str, Any]] = {}
    ordered_keys: list[str] = []

    if eff_range == "24h":
        bucket_unit = "hour"
        start_dt = (now - timedelta(hours=23)).replace(minute=0, second=0, microsecond=0)
        key_len = 13  # YYYY-MM-DDTHH
        for i in range(24):
            dt = start_dt + timedelta(hours=i)
            k = dt.strftime("%Y-%m-%dT%H")
            ordered_keys.append(k)
            buckets[k] = {
                "key": k,
                "label": dt.strftime("%H:00"),
                "total": 0,
                "cached": 0,
                "calls": 0,
                "cost_usd": 0.0,
                "by_series": {},
            }
    else:
        bucket_unit = "day"
        days = 7 if eff_range == "7d" else 30
        start_dt = (now - timedelta(days=days - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
        key_len = 10  # YYYY-MM-DD
        for i in range(days):
            dt = start_dt + timedelta(days=i)
            k = dt.strftime("%Y-%m-%d")
            ordered_keys.append(k)
            buckets[k] = {
                "key": k,
                "label": dt.strftime("%b %d"),
                "total": 0,
                "cached": 0,
                "calls": 0,
                "cost_usd": 0.0,
                "by_series": {},
            }

    start_iso = start_dt.isoformat()

    # Resolve target repo paths
    target_repos: list[Path] = []
    seen_paths: set[str] = set()
    if eff_scope == "project":
        if active_repo is not None and active_repo.is_dir():
            target_repos.append(active_repo.resolve())
    else:
        for item in summarize_registered_repos(
            active_repo=active_repo, registry_file=eff_reg
        ):
            if not item.get("exists"):
                continue
            rp = Path(item["path"]).resolve()
            if str(rp) not in seen_paths:
                seen_paths.add(str(rp))
                target_repos.append(rp)
        if active_repo is not None and active_repo.is_dir():
            rp = active_repo.resolve()
            if str(rp) not in seen_paths:
                seen_paths.add(str(rp))
                target_repos.append(rp)

    series_totals: dict[str, dict[str, Any]] = {}
    grand_tokens = 0
    grand_cached = 0
    grand_calls = 0
    grand_cost = 0.0

    for rp in target_repos:
        sdb = db_path(rp)
        if not sdb.is_file():
            continue
        repo_label = rp.name
        try:
            conn = sqlite3.connect(str(sdb), timeout=3.0)
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                """
                SELECT created_at, role,
                       COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) AS tok,
                       COALESCE(cached_tokens, 0) AS cached,
                       COALESCE(cost_usd, 0.0) AS cost_usd
                FROM token_ledger
                WHERE created_at >= ?
                """,
                (start_iso,),
            ).fetchall()
            conn.close()
        except sqlite3.Error:
            continue

        for row in rows:
            ts = str(row["created_at"] or "")
            bkey = ts[:key_len]
            if bkey not in buckets:
                continue
            tok = int(row["tok"] or 0)
            cached = int(row["cached"] or 0)
            cost = float(row["cost_usd"] or 0.0)
            raw_role = str(row["role"] or "other").lower().strip()
            if raw_role.startswith("judge"):
                raw_role = "judge"
            elif raw_role.startswith("implementer"):
                raw_role = "implementer"
            skey = repo_label if eff_scope == "global" else raw_role

            b = buckets[bkey]
            b["total"] += tok
            b["cached"] += cached
            b["calls"] += 1
            b["cost_usd"] = round(b["cost_usd"] + cost, 6)
            b["by_series"][skey] = b["by_series"].get(skey, 0) + tok

            st = series_totals.setdefault(
                skey,
                {"key": skey, "label": skey, "total_tokens": 0, "cached_tokens": 0, "calls": 0, "cost_usd": 0.0},
            )
            st["total_tokens"] += tok
            st["cached_tokens"] += cached
            st["calls"] += 1
            st["cost_usd"] = round(st["cost_usd"] + cost, 6)

            grand_tokens += tok
            grand_cached += cached
            grand_calls += 1
            grand_cost += cost

    series_list = sorted(series_totals.values(), key=lambda x: (-x["total_tokens"], x["key"]))
    return {
        "scope": eff_scope,
        "range": eff_range,
        "bucket_unit": bucket_unit,
        "repo_count": len(target_repos),
        "active_project": active_repo.name if active_repo else "",
        "total_tokens": grand_tokens,
        "total_cached": grand_cached,
        "total_calls": grand_calls,
        "total_cost_usd": round(grand_cost, 4),
        "series": series_list,
        "points": [buckets[k] for k in ordered_keys],
    }
