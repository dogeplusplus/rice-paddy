"""Lightweight zero-dependency HTTP + SSE monitoring server for the Rice Paddy."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from .budget import BudgetManager
from .config import config_path, db_path, load_config, render_config_toml
from .db import FactoryDB, utc_now_iso
from .git_ops import _git
from .harness import ADAPTERS
from .memory import LearningsStore
from .milestones import MilestoneStore
from .models import FactoryState, TaskStatus
from .orchestrator import FactoryOrchestrator
from .profiles import PROFILES
from .registry import (
    DaemonPool,
    default_projects_dir,
    inspect_repo_candidate,
    load_registry,
    query_usage_timeseries,
    register_repo,
    setup_repo_for_factory,
    summarize_registered_repos,
    unregister_repo,
)
from .skills import VALID_ROLES, discover_skills, get_role_skill_slugs
from .system_telemetry import sample_host_telemetry

STATIC_DIR = Path(__file__).parent / "static"
APP_SOURCE_DIR = Path(__file__).resolve().parents[2]


def _pick_folder_native(default_dir: Path | None = None) -> str | None:
    """Open a native macOS Finder folder chooser dialog defaulting to `~/github`."""
    if sys.platform != "darwin":
        return None
    start_dir = default_dir if (default_dir and default_dir.is_dir()) else default_projects_dir()
    escaped = str(start_dir).replace('"', '\\"')
    script = (
        f'POSIX path of (choose folder with prompt "Select a repository folder for Rice Paddy" '
        f'default location POSIX file "{escaped}")'
    )
    try:
        res = subprocess.run(
            ["osascript", "-e", script],
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip().rstrip("/")
    except Exception:
        pass
    return None


def _run_app_self_update() -> dict[str, Any]:
    """Pull latest Rice Paddy changes cleanly via `git pull --ff-only`, or guide packaged installs."""
    if not (APP_SOURCE_DIR / ".git").exists():
        if sys.platform == "darwin":
            summary = "Standalone macOS app — download the latest DMG from GitHub Releases to update."
        else:
            summary = "Packaged install — re-run scripts/install_linux.sh or `uv tool install --force` to update."
        return {
            "ok": True,
            "updated": False,
            "packaged": True,
            "summary": summary,
        }
    before = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=APP_SOURCE_DIR,
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    pull = subprocess.run(
        ["git", "pull", "--ff-only"],
        cwd=APP_SOURCE_DIR,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    after = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=APP_SOURCE_DIR,
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    out = (pull.stdout or "").strip()
    err = (pull.stderr or "").strip()
    if pull.returncode != 0:
        return {
            "ok": False,
            "before": before,
            "after": after,
            "error": err or out or f"git pull exited {pull.returncode}",
        }
    updated = before != after
    return {
        "ok": True,
        "updated": updated,
        "before": before,
        "after": after,
        "summary": (
            f"Updated {before} → {after}. Restart Rice Paddy to load the new build."
            if updated
            else f"Already up to date ({after})."
        ),
        "restart_required": updated,
    }


def _build_empty_payload(repo_path: Path | None) -> dict[str, Any]:
    """Safe fallback payload when no repository is selected or initialized yet."""
    return {
        "uninitialized": True,
        "project": {
            "name": repo_path.name if repo_path else "Rice Paddy",
            "repo": str(repo_path) if repo_path else "",
            "domain_goal": "Select or initialize a repository to start your Rice Paddy.",
            "profile": "general",
            "mode": "lean",
            "parallel_workers": 1,
            "judge_reviewers": 1,
            "harnesses": {"scout": "pi", "implementer": "pi", "judge": "pi"},
            "models": {"scout": "", "implementer": "", "judge": ""},
        },
        "state": {
            "factory_state": "idle",
            "active_phase": "",
            "active_task_id": "",
            "active_task_title": "",
            "baseline_test_count": None,
            "consecutive_failures": 0,
            "cooldown_until": "",
            "scout_status": "",
            "scout_status_reason": "",
            "scout_suggested_directions": [],
            "scout_paused_reason": "",
        },
        "budget": {
            "window_hours": 5.0,
            "window_tokens_used": 0,
            "window_tokens_limit": 400_000,
            "window_requests_used": 0,
            "window_requests_limit": 45,
            "daily_usd_used": 0.0,
            "daily_usd_limit": 15.0,
            "utilization_ratio": 0.0,
            "throttled": False,
            "exhausted": False,
            "reason": "",
            "resume_at": "",
        },
        "usage_by_role": [],
        "token_breakdown": {
            "window_hours": 5.0,
            "window_total_tokens": 0,
            "window_total_calls": 0,
            "all_time_total_tokens": 0,
            "agents": [],
            "timeline": [],
        },
        "active_workers": [],
        "tasks": [],
        "events": [],
    }

MODELS_BY_HARNESS: dict[str, list[str]] = {
    "agy": [
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-low",
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-medium",
        "gemini-4-carbon-high",
        "gemini-4-carbon-low",
        "gemini-helium-low",
        "gemini-helium-medium",
        "gemini-helium-high",
        "gemini-4-hydrogen-low",
        "gemini-4-hydrogen-medium",
        "gemini-4-hydrogen-high",
        "claude-sonnet-5-5-medium",
        "claude-sonnet-5-5-high",
        "claude-opus-5-5-medium",
        "claude-opus-5-5-high",
    ],
    "claude": [
        "sonnet",
        "opus",
        "haiku",
    ],
    "codex": [
        "o3",
        "o4-mini",
        "gpt-5-codex",
        "gpt-4.1",
    ],
    "pi": [
        "omlx/Qwen4-35B-A3B-oQ4e-mtp",
        "omlx/Muse-Glimmer-1.5-30B-oQ4e",
        "huggingface/deepseek-ai/DeepSeek-V4.1-Flash",
        "huggingface/Qwen/Qwen3-Coder-Next",
        "huggingface/moonshotai/Kimi-K2.7-Code",
    ],
    "opencode": [
        "openrouter/google/gemini-4-neon",
        "openrouter/google/gemini-4-carbon",
        "openrouter/google/gemini-helium",
        "openrouter/google/gemini-4-hydrogen",
        "openrouter/google/gemini-3.5-flash",
    ],
    "mock": [
        "default",
    ],
}

MODEL_PRESETS = MODELS_BY_HARNESS["agy"]
STATIC_ASSETS: dict[str, tuple[str, str]] = {
    "/static/app.css": ("app.css", "text/css; charset=utf-8"),
    "/static/kanban.css": ("kanban.css", "text/css; charset=utf-8"),
    "/static/kanban.js": ("kanban.js", "application/javascript; charset=utf-8"),
    "/static/paddy_topologies.js": ("paddy_topologies.js", "application/javascript; charset=utf-8"),
    "/static/paddy_art_directions.js": ("paddy_art_directions.js", "application/javascript; charset=utf-8"),
    "/static/paddy_harvest.js": ("paddy_harvest.js", "application/javascript; charset=utf-8"),
    "/static/paddy_ambient.js": ("paddy_ambient.js", "application/javascript; charset=utf-8"),
    "/static/paddy3d.js": ("paddy3d.js", "application/javascript; charset=utf-8"),
    "/static/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/static/app-icon.png": ("app-icon.png", "image/png"),
}


def _row_to_run_dict(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "task_id": str(row["task_id"]),
        "attempt": int(row["attempt"]),
        "branch": str(row["branch"]),
        "worktree_path": str(row["worktree_path"]),
        "status": str(row["status"]),
        "diff_lines": int(row["diff_lines"]),
        "files_changed": json.loads(row["files_changed_json"]),
        "verification_passed": bool(row["verification_passed"]),
        "verification": json.loads(row["verification_json"]),
        "judge_decision": str(row["judge_decision"]),
        "judge": json.loads(row["judge_json"]),
        "merged_commit": str(row["merged_commit"]),
        "error": str(row["error"]),
        "started_at": str(row["started_at"]),
        "finished_at": str(row["finished_at"]),
    }


def _build_unit_detail(
    repo_path: Path, role: str, worker_index: int | None = None
) -> dict[str, Any]:
    cfg = load_config(repo_path)
    db = FactoryDB(db_path(repo_path))
    state = db.get_state_snapshot()
    tasks = db.list_tasks(limit=40)
    in_progress_tasks = [t for t in tasks if t.status.value == "in_progress"]
    active_task = next((t for t in tasks if t.id == state.get("active_task_id")), None)

    # If a specific parallel worker slot was requested, bind to that worker's in-progress task
    scoped_task = None
    if role == "implementer" and worker_index is not None and worker_index >= 1:
        if worker_index - 1 < len(in_progress_tasks):
            scoped_task = in_progress_tasks[worker_index - 1]

    # Find latest run (scoped to worker's task when requested)
    latest_run: dict[str, Any] | None = None
    latest_task = scoped_task or active_task
    with db._tx() as conn:
        if scoped_task is not None:
            row = conn.execute(
                "SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1",
                (scoped_task.id,),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT * FROM runs ORDER BY started_at DESC LIMIT 1"
            ).fetchone()
        if row:
            latest_run = _row_to_run_dict(row)
            if latest_task is None:
                latest_task = db.get_task(latest_run["task_id"])

    if role == "implementer":
        diff_preview = ""
        files_changed: list[str] = []
        worktree_path = ""
        branch = ""
        is_worker_active = (
            scoped_task is not None
            if worker_index is not None and worker_index > 1
            else (
                scoped_task is not None
                or state.get("active_phase") in ("implementer", "merge")
                or bool(in_progress_tasks)
            )
        )
        run_for_view = latest_run if (worker_index is None or scoped_task is not None or worker_index == 1) else None
        task_for_view = latest_task if (worker_index is None or scoped_task is not None or worker_index == 1) else None
        if run_for_view:
            worktree_path = run_for_view["worktree_path"]
            branch = run_for_view["branch"]
            files_changed = run_for_view["files_changed"]
            wt = Path(worktree_path)
            if wt.exists():
                # Live diff from active worktree!
                st = _git(wt, ["status", "--short"], check=False).stdout.strip()
                df = _git(wt, ["diff", "HEAD"], check=False).stdout
                if not df:
                    df = _git(wt, ["diff", "--cached"], check=False).stdout
                diff_preview = (f"# Live worktree status:\n{st}\n\n" if st else "") + df[:3500]
            elif run_for_view["merged_commit"]:
                show = _git(
                    repo_path,
                    ["show", "--stat", "--patch", run_for_view["merged_commit"]],
                    check=False,
                ).stdout
                diff_preview = show[:3500]
        slot_suffix = f" #{worker_index}" if worker_index is not None and cfg.team.parallel_workers > 1 else ""
        return {
            "role": "implementer",
            "worker_index": worker_index or 1,
            "title": f"Plant-Bot{slot_suffix} (Implementer)",
            "harness": cfg.team.implementer.harness,
            "model": cfg.team.implementer.model or "(default)",
            "active": is_worker_active,
            "task_id": task_for_view.id if task_for_view else "",
            "task_title": task_for_view.title if task_for_view else "Standing by for next task",
            "branch": branch,
            "worktree_path": worktree_path,
            "files_changed": files_changed,
            "diff_lines": run_for_view["diff_lines"] if run_for_view else 0,
            "diff_preview": diff_preview or "(No active diff yet — run a cycle to see live code edits.)",
        }

    if role == "verifier":
        checks = []
        if latest_run and isinstance(latest_run.get("verification"), dict):
            checks = latest_run["verification"].get("checks", [])
        return {
            "role": "verifier",
            "title": "Inspect-Bot (Deterministic Verifier)",
            "harness": "deterministic (zero-LLM)",
            "model": "0 tokens",
            "active": state.get("active_phase") == "verifier",
            "task_id": latest_task.id if latest_task else "",
            "task_title": latest_task.title if latest_task else "Standby",
            "baseline_test_count": state.get("baseline_test_count"),
            "commands": cfg.verification.commands,
            "passed": latest_run["verification_passed"] if latest_run else None,
            "summary": (latest_run.get("verification") or {}).get("summary", "") if latest_run else "",
            "checks": [
                {
                    "command": c.get("command", ""),
                    "passed": bool(c.get("passed", False)),
                    "exit_code": c.get("exit_code", 0),
                    "duration_seconds": round(float(c.get("duration_seconds", 0.0)), 2),
                    "output_tail": ((c.get("stdout", "") + "\n" + c.get("stderr", "")).strip())[-600:],
                }
                for c in checks
            ],
        }

    if role == "judge":
        # Find latest run that actually had a judge verdict
        j_run = latest_run
        with db._tx() as conn:
            row = conn.execute(
                "SELECT * FROM runs WHERE judge_decision != '' ORDER BY started_at DESC LIMIT 1"
            ).fetchone()
            if row:
                j_run = {
                    "task_id": str(row["task_id"]),
                    "files_changed": json.loads(row["files_changed_json"]),
                    "diff_lines": int(row["diff_lines"]),
                    "judge_decision": str(row["judge_decision"]),
                    "judge": json.loads(row["judge_json"]),
                }
        j_task = db.get_task(j_run["task_id"]) if j_run and j_run.get("task_id") else latest_task
        judge_data = (j_run or {}).get("judge") or {}
        return {
            "role": "judge",
            "title": "Owl-Judge (Blind Judge)",
            "harness": cfg.team.judge.harness,
            "model": cfg.team.judge.model or "(default)",
            "active": state.get("active_phase") == "judge",
            "task_id": j_task.id if j_task else "",
            "task_title": j_task.title if j_task else "No review yet",
            "decision": judge_data.get("decision", (j_run or {}).get("judge_decision", "PENDING")),
            "confidence": judge_data.get("confidence", 0.0),
            "summary": judge_data.get("summary", "Waiting for verified diff to review blindly."),
            "issues": judge_data.get("issues", []),
            "files_reviewed": (j_run or {}).get("files_changed", []),
        }

    # Scout / Supervisor
    scout_tasks = [
        {"id": t.id, "title": t.title, "status": t.status.value, "source": t.source}
        for t in tasks[:8]
    ]
    learnings = LearningsStore(repo_path).read_for_prompt(max_chars=900)
    return {
        "role": "scout",
        "title": "Scout-Bot (Planner & Supervisor)",
        "harness": cfg.team.scout.harness,
        "model": cfg.team.scout.model or "(default)",
        "active": state.get("active_phase") == "scout",
        "spec_exists": (repo_path / "SPEC.md").exists(),
        "queued_count": (state.get("task_counts") or {}).get("queued", 0),
        "recent_tasks": scout_tasks,
        "learnings": learnings or "(No repo learnings recorded yet.)",
    }


_SKIP_DIRS = {
    ".git", ".rice-paddy", ".factory", "node_modules", ".venv", "venv",
    "__pycache__", "dist", "build", "target", ".pytest_cache",
    ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache",
    "out", "coverage", "htmlcov", ".mypy_cache", ".ruff_cache",
    ".vscode", ".idea", "storybook-static", "tmp", "var", "work",
    "site-packages", "public",
}
_SKIP_FILE_SUFFIXES = (".d.ts", ".min.js", ".min.css", ".bundle.js", ".map")
_CODE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".py", ".css", ".rs", ".go", ".kt", ".swift"}


def _classify_building(rel_path: str) -> str:
    low = rel_path.lower()
    name = Path(low).stem
    if name in ("main", "index", "app", "cli", "server", "orchestrator"):
        return "hall"
    if any(k in name for k in ("router", "machine", "state", "engine", "manager")):
        return "guildhouse"
    if any(k in name for k in ("policy", "config", "types", "model", "schema", "verifier", "budget")):
        return "study"
    if any(k in name for k in ("style", "css", "theme", "ui", "view", "dashboard", "kanban")):
        return "workshop"
    return "granary"


def _extract_relative_imports(text: str) -> list[str]:
    targets: list[str] = []
    # JS/TS: import ... from "./foo" or '../bar'
    for m in re.finditer(r"""from\s+['"](\.\.?/[^'"]+)['"]""", text):
        targets.append(m.group(1))
    for m in re.finditer(r"""import\s+['"](\.\.?/[^'"]+)['"]""", text):
        targets.append(m.group(1))
    # Python: from .foo import ...
    for m in re.finditer(r"""^\s*from\s+(\.+[a-zA-Z0-9_.]*)\s+import""", text, re.MULTILINE):
        targets.append(m.group(1))
    return targets


_ARCHETYPE_SUMMARY_PREFIX: dict[str, str] = {
    "hall": "Core orchestration module",
    "guildhouse": "State & routing engine",
    "study": "Policy & data model module",
    "workshop": "UI & presentation module",
    "granary": "Support & utility module",
}


def _one_line_summary(text: str, max_len: int = 130) -> str:
    cleaned = " ".join(str(text or "").strip().split())
    if not cleaned:
        return ""
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 1].rstrip(" ,;:-") + "…"


def _extract_public_exports(text: str, ext: str, limit: int = 12) -> list[dict[str, str]]:
    """Lightweight regex extraction of public exported symbols (no full AST/LLM)."""
    found: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(name: str, kind: str) -> None:
        if not name or name in seen or len(found) >= limit:
            return
        seen.add(name)
        found.append({"name": name, "kind": kind})

    low_ext = ext.lower()
    if low_ext in (".ts", ".tsx", ".js", ".jsx"):
        patterns: list[tuple[str, str]] = [
            (r"^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)", "fn"),
            (r"^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)", "class"),
            (r"^\s*export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)", "type"),
            (r"^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)", "const"),
        ]
        for pat, kind in patterns:
            for m in re.finditer(pat, text, re.MULTILINE):
                _add(m.group(1), kind)
                if len(found) >= limit:
                    return found
    elif low_ext == ".py":
        patterns = [
            (r"^(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(", "fn"),
            (r"^class\s+([A-Za-z][A-Za-z0-9_]*)\b", "class"),
            (r"^([A-Z][A-Z0-9_]{2,})\s*(?::[^=\n]+)?=", "const"),
        ]
        for pat, kind in patterns:
            for m in re.finditer(pat, text, re.MULTILINE):
                _add(m.group(1), kind)
                if len(found) >= limit:
                    return found
    elif low_ext == ".go":
        for pat, kind in (
            (r"^func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*)\s*\(", "fn"),
            (r"^type\s+([A-Z][A-Za-z0-9_]*)\s+", "type"),
        ):
            for m in re.finditer(pat, text, re.MULTILINE):
                _add(m.group(1), kind)
                if len(found) >= limit:
                    return found
    elif low_ext == ".rs":
        for pat, kind in (
            (r"^\s*pub\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)", "fn"),
            (r"^\s*pub\s+(?:struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)", "type"),
            (r"^\s*pub\s+(?:const|static)\s+([A-Za-z_][A-Za-z0-9_]*)", "const"),
        ):
            for m in re.finditer(pat, text, re.MULTILINE):
                _add(m.group(1), kind)
                if len(found) >= limit:
                    return found
    return found


def _extract_file_summary(
    text: str, ext: str, archetype: str, stem: str, exports: list[dict[str, str]], rel_path: str = ""
) -> str:
    """Extract 1-sentence purpose from leading docstring/JSDoc/comment, or synthesize cleanly."""
    head = text[:2000]
    low_ext = ext.lower()
    raw_doc = ""

    if low_ext == ".py":
        # Strip leading shebang, encoding, blank lines, and # comments before checking docstring
        stripped = re.sub(r"^(?:#[^\n]*\n|\s*\n)*", "", head)
        m = re.match(r'^(?:r|u|f|fr|rf)?("""|\'\'\')([\s\S]*?)\1', stripped)
        if m:
            raw_doc = m.group(2)
        else:
            comment_lines: list[str] = []
            for ln in head.splitlines()[:8]:
                s = ln.strip()
                if not s:
                    if comment_lines:
                        break
                    continue
                if s.startswith("#!"):
                    continue
                if s.startswith("#"):
                    cleaned_ln = s.lstrip("#").strip()
                    if cleaned_ln and not cleaned_ln.startswith(("coding:", "-*-")):
                        comment_lines.append(cleaned_ln)
                else:
                    break
            raw_doc = " ".join(comment_lines)
    else:
        stripped = head.lstrip()
        m = re.match(r"^/\*\*?([\s\S]*?)\*/", stripped)
        if m:
            lines = []
            for ln in m.group(1).splitlines():
                s = ln.strip().lstrip("*").strip()
                if not s or set(s) <= {"=", "-", "*"}:
                    continue
                if s.startswith("@"):
                    continue
                lines.append(s)
                if len(lines) >= 2:
                    break
            raw_doc = " ".join(lines)
        else:
            comment_lines = []
            for ln in stripped.splitlines()[:6]:
                s = ln.strip()
                if s.startswith("//"):
                    cleaned_ln = s.lstrip("/").strip()
                    if cleaned_ln and not set(cleaned_ln) <= {"=", "-"}:
                        comment_lines.append(cleaned_ln)
                elif not s and not comment_lines:
                    continue
                else:
                    break
            raw_doc = " ".join(comment_lines)

    if raw_doc:
        first_para = raw_doc.strip().split("\n\n", 1)[0]
        sentence = _one_line_summary(first_para, max_len=140)
        if len(sentence) >= 8:
            return sentence

    low_rel = rel_path.lower().replace("\\", "/")
    if "/api/" in f"/{low_rel}" and Path(low_rel).stem == "route":
        methods = re.findall(r"\bexport\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b", text)
        route_seg = low_rel.split("/api/", 1)[1].rsplit("/route.", 1)[0]
        m_str = ", ".join(dict.fromkeys(methods)) or "HTTP"
        return f"API route handler ({m_str}) serving /api/{route_seg}."
    if Path(low_rel).stem == "page" and low_rel.endswith((".tsx", ".jsx")):
        seg = low_rel.rsplit("/page.", 1)[0].split("/app/", 1)[-1]
        route_name = "/" if seg in ("app", "frontend/app", "src/app", "") else f"/{seg}"
        return f"Next.js page entrypoint rendering the {route_name} route."
    if Path(low_rel).stem == "layout" and low_rel.endswith((".tsx", ".jsx")):
        return "Root application shell layout, fonts, and metadata wrapper."
    if low_rel.endswith(".css"):
        return f"Stylesheet defining visual tokens and layout rules for {stem}."

    prefix = _ARCHETYPE_SUMMARY_PREFIX.get(archetype, "Source module")
    if exports:
        top_names = ", ".join(e["name"] for e in exports[:3])
        extra = f" (+{len(exports) - 3} more)" if len(exports) > 3 else ""
        return f"{prefix} exporting {top_names}{extra}."
    return f"{prefix} implementing {stem}."


def _collect_git_file_history(
    repo_path: Path, max_commits: int = 50
) -> tuple[dict[str, list[dict[str, str]]], dict[str, int]]:
    """Single fast git log pass returning recent commits (up to 3) & commit count per file."""
    res = _git(
        repo_path,
        [
            "log",
            f"-n{max_commits}",
            "--name-only",
            "--format===COMMIT==%h\x1f%s\x1f%cr",
        ],
        check=False,
    )
    if res.returncode != 0 or not res.stdout.strip():
        return {}, {}

    commits_by_file: dict[str, list[dict[str, str]]] = {}
    counts_by_file: dict[str, int] = {}
    cur_commit: dict[str, str] | None = None

    for line in res.stdout.splitlines():
        if line.startswith("==COMMIT=="):
            parts = line[len("==COMMIT==") :].split("\x1f", 2)
            if len(parts) == 3:
                cur_commit = {
                    "sha": parts[0].strip(),
                    "subject": _one_line_summary(parts[1], max_len=90),
                    "when": parts[2].strip(),
                }
            else:
                cur_commit = None
            continue
        rel = line.strip().replace("\\", "/")
        if not rel or cur_commit is None:
            continue
        counts_by_file[rel] = counts_by_file.get(rel, 0) + 1
        bucket = commits_by_file.setdefault(rel, [])
        if len(bucket) < 3:
            bucket.append(cur_commit)

    return commits_by_file, counts_by_file


def _collect_file_tasks(
    repo_path: Path, valid_paths: set[str]
) -> dict[str, list[dict[str, str]]]:
    """Map source file paths to up to 3 recent factory tasks touching them."""
    db_file = db_path(repo_path)
    if not db_file.exists() or not valid_paths:
        return {}
    try:
        db = FactoryDB(db_file)
        tasks = db.list_tasks(limit=100)
        task_by_id = {t.id: t for t in tasks}
        file_task_ids: dict[str, list[str]] = {}

        def _record(fpath: str, tid: str) -> None:
            norm = str(fpath or "").strip().replace("\\", "/").lstrip("./")
            if norm not in valid_paths:
                return
            bucket = file_task_ids.setdefault(norm, [])
            if tid not in bucket and len(bucket) < 3:
                bucket.append(tid)

        with db._tx() as conn:
            run_rows = conn.execute(
                "SELECT task_id, files_changed_json FROM runs ORDER BY started_at DESC LIMIT 200"
            ).fetchall()
        for row in run_rows:
            tid = str(row["task_id"])
            if tid not in task_by_id:
                continue
            try:
                changed = json.loads(row["files_changed_json"] or "[]")
            except json.JSONDecodeError:
                changed = []
            for fpath in changed:
                _record(fpath, tid)

        for t in tasks:
            for fpath in t.scope_files:
                _record(fpath, t.id)

        out: dict[str, list[dict[str, str]]] = {}
        for fpath, tids in file_task_ids.items():
            out[fpath] = [
                {
                    "id": task_by_id[tid].id,
                    "title": task_by_id[tid].title,
                    "status": task_by_id[tid].status.value,
                }
                for tid in tids[:3]
                if tid in task_by_id
            ]
        return out
    except Exception:
        return {}


def _extract_spec_goals(repo_path: Path, limit: int = 8) -> list[str]:
    """Extract concise product goals/capabilities from SPEC.md if present."""
    spec_file = repo_path / "SPEC.md"
    if not spec_file.exists():
        return []
    try:
        text = spec_file.read_text(encoding="utf-8", errors="ignore")[:8000]
    except OSError:
        return []

    goals: list[str] = []
    seen: set[str] = set()
    skip_headings = {
        "overview",
        "table of contents",
        "testing",
        "constraints",
        "non-goals",
        "out of scope",
        "references",
    }

    for raw_line in text.splitlines():
        ln = raw_line.strip()
        if not ln:
            continue
        candidate = ""
        if re.match(r"^(?:[-*]|\d+\.)\s+", ln):
            candidate = re.sub(r"^(?:[-*]|\d+\.)\s+", "", ln)
        elif ln.startswith("## "):
            heading = ln[3:].strip()
            if heading.lower() not in skip_headings:
                candidate = heading
        if not candidate:
            continue
        # Strip basic markdown emphasis/backticks
        candidate = re.sub(r"[`*_]", "", candidate).strip()
        candidate = _one_line_summary(candidate, max_len=120)
        key = candidate.lower()
        if len(candidate) >= 6 and key not in seen:
            seen.add(key)
            goals.append(candidate)
            if len(goals) >= limit:
                break
    return goals


def _collect_git_hotspots(
    repo_path: Path, max_commits: int = 30, limit: int = 5
) -> list[dict[str, Any]]:
    """Top N most-frequently changed source files in the last 30 git commits."""
    res = _git(repo_path, ["log", f"-n{max_commits}", "--name-only", "--format="], check=False)
    if res.returncode != 0 or not res.stdout.strip():
        return []
    counts: Counter[str] = Counter()
    for line in res.stdout.splitlines():
        rel = line.strip().replace("\\", "/")
        if not rel:
            continue
        p = Path(rel)
        if p.suffix.lower() not in _CODE_EXTS:
            continue
        if any(part in _SKIP_DIRS for part in p.parts):
            continue
        counts[rel] += 1
    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
    return [{"path": path, "commits": cnt} for path, cnt in ranked]


def _read_recent_pitfalls(repo_path: Path, limit: int = 5) -> list[str]:
    """Return last N recorded learnings/pitfalls from .factory/learnings.md (most recent first)."""
    store = LearningsStore(repo_path)
    if not store.path.exists():
        return []
    try:
        lines = [
            ln[2:].strip()
            for ln in store.path.read_text(encoding="utf-8", errors="ignore").splitlines()
            if ln.startswith("- [")
        ]
    except OSError:
        return []
    return list(reversed(lines[-limit:]))


def _build_village_map(repo_path: Path) -> dict[str, Any]:
    """Deterministically map real codebase modules & imports into a growing Chinese countryside village."""
    modules: list[dict[str, Any]] = []
    test_stem_to_file: dict[str, str] = {}
    all_files: list[Path] = []

    for root, dirs, files in os.walk(repo_path):
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS)
        for f in sorted(files):
            p = Path(root) / f
            if p.suffix.lower() not in _CODE_EXTS:
                continue
            if any(f.lower().endswith(sfx) for sfx in _SKIP_FILE_SUFFIXES):
                continue
            rel = str(p.relative_to(repo_path)).replace("\\", "/")
            low = rel.lower()
            if (
                low.startswith(("tests/", "test/", "scripts/"))
                or "/tests/" in low
                or "/test/" in low
                or "/scripts/" in low
                or ".test." in low
                or ".spec." in low
                or Path(low).stem.startswith("test_")
            ):
                stem = Path(low).stem.replace(".test", "").replace(".spec", "")
                if stem.startswith("test_"):
                    stem = stem[5:]
                test_stem_to_file.setdefault(stem, rel)
                continue
            all_files.append(p)

    # Index up to 48 real source modules (3D village curates top 9; Codebase Guide covers full architecture)
    file_entries: list[tuple[str, Path, int, str]] = []
    for p in all_files:
        rel = str(p.relative_to(repo_path)).replace("\\", "/")
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        loc = sum(1 for ln in text.splitlines() if ln.strip())
        file_entries.append((rel, p, loc, text))

    file_entries.sort(key=lambda x: (-x[2], x[0]))
    file_entries = file_entries[:48]

    by_rel = {rel: (p, loc, text) for rel, p, loc, text in file_entries}
    stem_to_rel: dict[str, str] = {}
    for rel, p, _, _ in file_entries:
        stem_to_rel[str(Path(rel).with_suffix("")).replace("\\", "/")] = rel
        stem_to_rel[p.stem] = rel

    commits_by_file, commit_counts = _collect_git_file_history(repo_path, max_commits=50)
    tasks_by_file = _collect_file_tasks(repo_path, set(by_rel.keys()))

    roads: list[dict[str, str]] = []
    seen_roads: set[tuple[str, str]] = set()
    imports_from_map: dict[str, set[str]] = {rel: set() for rel, _, _, _ in file_entries}
    imported_by_map: dict[str, set[str]] = {rel: set() for rel, _, _, _ in file_entries}

    for rel, p, loc, text in file_entries:
        stem = p.stem.lower()
        test_file = test_stem_to_file.get(stem, "")
        has_tests = bool(test_file)
        archetype = _classify_building(rel)
        # Tier 1 = humble thatched hut, Tier 2 = timber cottage, Tier 3 = grand multi-eave courtyard pavilion
        if archetype == "hall" or loc >= 150 or (loc >= 85 and has_tests):
            tier = 3
        elif loc >= 45 or has_tests:
            tier = 2
        else:
            tier = 1

        district = str(Path(rel).parent).replace("\\", "/")
        seed = int(hashlib.sha256(rel.encode("utf-8")).hexdigest()[:8], 16)
        exports = _extract_public_exports(text, p.suffix, limit=12)
        summary = _extract_file_summary(text, p.suffix, archetype, p.stem, exports, rel_path=rel)
        modules.append(
            {
                "id": rel,
                "name": p.stem,
                "file": p.name,
                "district": district if district != "." else "root",
                "archetype": archetype,
                "loc": loc,
                "has_tests": has_tests,
                "test_file": test_file,
                "tier": tier,
                "seed": seed,
                "summary": summary,
                "exports": exports,
                "imports_from": [],
                "imported_by": [],
                "recent_commits": commits_by_file.get(rel, []),
                "commit_count": commit_counts.get(rel, 0),
                "recent_tasks": tasks_by_file.get(rel, []),
            }
        )

        # Resolve relative imports into stone roads / bridges + directed dependency graph
        for imp in _extract_relative_imports(text):
            target_rel = ""
            if imp.startswith("./") or imp.startswith("../"):
                resolved = os.path.normpath(os.path.join(os.path.dirname(rel), imp)).replace("\\", "/")
                target_rel = by_rel.get(resolved) and resolved or stem_to_rel.get(resolved, "")
            elif imp.startswith("."):
                mod_name = imp.lstrip(".").split(".")[0]
                target_rel = stem_to_rel.get(mod_name, "")
            if target_rel and target_rel != rel:
                imports_from_map[rel].add(target_rel)
                imported_by_map[target_rel].add(rel)
                edge = (min(rel, target_rel), max(rel, target_rel))
                if edge not in seen_roads:
                    seen_roads.add(edge)
                    roads.append({"from": rel, "to": target_rel})

    for mod in modules:
        mid = mod["id"]
        mod["imports_from"] = sorted(imports_from_map.get(mid, set()))
        mod["imported_by"] = sorted(imported_by_map.get(mid, set()))

    return {
        "buildings": modules,
        "roads": roads,
        "total_loc": sum(m["loc"] for m in modules),
        "tested_modules": sum(1 for m in modules if m["has_tests"]),
    }


def _build_tech_lead_brief(repo_path: Path) -> dict[str, Any]:
    """Zero-LLM executive status brief computed live from SQLite + git."""
    cfg = load_config(repo_path)
    db = FactoryDB(db_path(repo_path))
    state = db.get_state_snapshot()
    budget = BudgetManager(db, cfg.budget).snapshot()
    tasks = db.list_tasks(limit=200)
    since_24h = (datetime.now(timezone.utc) - timedelta(hours=24)).replace(microsecond=0).isoformat()

    merged = [t for t in tasks if t.status.value == "merged"]
    review = [t for t in tasks if t.status.value == "awaiting_review"]
    in_prog = [t for t in tasks if t.status.value == "in_progress"]
    queued = [t for t in tasks if t.status.value == "queued"]
    failed = [t for t in tasks if t.status.value == "failed"]

    with db._tx() as conn:
        ledger_row = conn.execute(
            """
            SELECT
                COUNT(*) AS calls,
                COALESCE(SUM(ok), 0) AS ok_calls,
                COALESCE(SUM(rate_limited), 0) AS rate_limits,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd), 0.0) AS cost_usd,
                COALESCE(SUM(duration_seconds), 0.0) AS total_seconds
            FROM token_ledger
            """
        ).fetchone()
        judge_rows = conn.execute(
            "SELECT task_id, attempt, judge_decision, judge_json, finished_at FROM runs WHERE judge_decision != '' ORDER BY started_at DESC LIMIT 50"
        ).fetchall()
        runs_24h_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM runs WHERE started_at >= ?",
            (since_24h,),
        ).fetchone()
        timing_rows = conn.execute(
            "SELECT started_at, finished_at FROM runs WHERE finished_at != '' ORDER BY started_at DESC LIMIT 50"
        ).fetchall()

    inp = int(ledger_row["input_tokens"]) if ledger_row else 0
    cached = int(ledger_row["cached_tokens"]) if ledger_row else 0
    cache_hit = round(cached / (inp + cached), 4) if (inp + cached) > 0 else 0.0

    approvals = 0
    revisions = 0
    first_pass_total = 0
    first_pass_ok = 0
    confidences: list[float] = []
    catches: list[dict[str, Any]] = []
    task_map = {t.id: t.title for t in tasks}
    for jr in judge_rows:
        dec = str(jr["judge_decision"])
        attempt = int(jr["attempt"] or 1)
        jd = json.loads(jr["judge_json"] or "{}")
        if attempt == 1:
            first_pass_total += 1
            if dec == "APPROVE":
                first_pass_ok += 1
        if dec == "APPROVE":
            approvals += 1
            if isinstance(jd.get("confidence"), (int, float)):
                confidences.append(float(jd["confidence"]))
        else:
            revisions += 1
            catches.append(
                {
                    "task_id": str(jr["task_id"]),
                    "task_title": task_map.get(str(jr["task_id"]), str(jr["task_id"])),
                    "decision": dec,
                    "summary": str(jd.get("summary", "")),
                    "issues": jd.get("issues", [])[:3],
                }
            )

    total_judged = approvals + revisions
    if first_pass_total > 0:
        first_pass_rate: float | None = round(first_pass_ok / first_pass_total, 3)
    elif total_judged > 0:
        first_pass_rate = round(approvals / total_judged, 3)
    else:
        first_pass_rate = None
    revision_rate = round(revisions / total_judged, 3) if total_judged > 0 else 0.0

    run_durations: list[float] = []
    for tr in timing_rows:
        try:
            st = datetime.fromisoformat(str(tr["started_at"]))
            fn = datetime.fromisoformat(str(tr["finished_at"]))
            delta = (fn - st).total_seconds()
            if delta >= 0:
                run_durations.append(delta)
        except ValueError:
            continue
    avg_run_seconds = round(sum(run_durations) / len(run_durations), 1) if run_durations else 0.0
    merged_24h = sum(1 for t in merged if t.updated_at >= since_24h)
    total_runs_24h = int(runs_24h_row["cnt"]) if runs_24h_row else 0

    avg_conf = round(sum(confidences) / len(confidences), 3) if confidences else None
    health = (
        "attention"
        if state.get("factory_state") == "circuit_open"
        else ("throttled" if budget.throttled else "healthy")
    )

    ms_items = MilestoneStore(repo_path).list_milestones()
    milestones_summary = {
        "items": [asdict(m) for m in ms_items],
        "total": len(ms_items),
        "done": sum(1 for m in ms_items if m.status == "done"),
        "open": sum(1 for m in ms_items if m.status != "done"),
        "p0_total": sum(1 for m in ms_items if m.priority == "P0"),
        "p0_done": sum(1 for m in ms_items if m.priority == "P0" and m.status == "done"),
        "p0_open": sum(1 for m in ms_items if m.priority == "P0" and m.status != "done"),
        "p1_total": sum(1 for m in ms_items if m.priority == "P1"),
        "p1_done": sum(1 for m in ms_items if m.priority == "P1" and m.status == "done"),
    }

    queued_sorted = sorted(queued, key=lambda t: (-t.priority, t.created_at))
    active_work = [
        {"id": t.id, "title": t.title, "priority": t.priority, "status": t.status.value}
        for t in in_prog
    ] + [
        {"id": t.id, "title": t.title, "priority": t.priority, "status": t.status.value}
        for t in queued_sorted[:4]
    ]

    capabilities = {
        "spec_goals": _extract_spec_goals(repo_path, limit=8),
        "recent_shipped": [
            {
                "id": t.id,
                "title": t.title,
                "commit": t.merged_commit[:8],
                "summary": _one_line_summary(t.description, max_len=120),
                "source": t.source,
            }
            for t in merged[:8]
        ],
    }

    village = _build_village_map(repo_path)
    from .codebase_guide import build_codebase_guide

    guide = build_codebase_guide(repo_path, village=village, spec_goals=capabilities["spec_goals"])
    return {
        "project": cfg.project.name,
        "domain_goal": cfg.project.domain_goal,
        "verification_commands": cfg.verification.commands,
        "architecture": village,
        "guide": guide,
        "health": health,
        "factory_state": state.get("factory_state"),
        "baseline_test_count": state.get("baseline_test_count"),
        "counts": {
            "total": len(tasks),
            "merged": len(merged),
            "awaiting_review": len(review),
            "in_progress": len(in_prog),
            "queued": len(queued),
            "failed": len(failed),
        },
        "judge": {
            "approvals": approvals,
            "revisions": revisions,
            "avg_confidence": avg_conf,
            "recent_catches": catches[:5],
        },
        "telemetry": {
            "calls": int(ledger_row["calls"]) if ledger_row else 0,
            "ok_calls": int(ledger_row["ok_calls"]) if ledger_row else 0,
            "rate_limits": int(ledger_row["rate_limits"]) if ledger_row else 0,
            "input_tokens": inp,
            "output_tokens": int(ledger_row["output_tokens"]) if ledger_row else 0,
            "cached_tokens": cached,
            "cache_hit_ratio": cache_hit,
            "compute_minutes": round(float(ledger_row["total_seconds"]) / 60.0, 1) if ledger_row else 0.0,
            "utilization_ratio": budget.utilization_ratio,
        },
        "shipped": [
            {"id": t.id, "title": t.title, "commit": t.merged_commit[:8], "source": t.source}
            for t in merged[:12]
        ],
        "review_queue": [
            {"id": t.id, "title": t.title, "review_ref": t.review_ref, "source": t.source}
            for t in review[:12]
        ],
        "milestones": milestones_summary,
        "velocity": {
            "merged_24h": merged_24h,
            "first_pass_rate": first_pass_rate,
            "revision_rate": revision_rate,
            "total_runs_24h": total_runs_24h,
            "avg_run_seconds": avg_run_seconds,
        },
        "capabilities": capabilities,
        "hotspots": _collect_git_hotspots(repo_path, max_commits=30, limit=5),
        "pitfalls": _read_recent_pitfalls(repo_path, limit=5),
        "active_work": active_work,
    }


def _build_payload(repo_path: Path) -> dict[str, Any]:
    cfg = load_config(repo_path)
    db = FactoryDB(db_path(repo_path))
    budget = BudgetManager(db, cfg.budget).snapshot()
    state = db.get_state_snapshot()
    since_24h = (datetime.now(timezone.utc) - timedelta(hours=24)).replace(microsecond=0).isoformat()
    harvested_cleared_at = db.get_kv("harvested_cleared_at", "")
    raw_tasks = db.list_tasks(limit=100)
    tasks = [
        asdict(t)
        for t in raw_tasks
        if not (harvested_cleared_at and t.status.value == "merged" and t.updated_at <= harvested_cleared_at)
    ]

    # Build per-worker live telemetry for parallel Plant-Bot slots (#1..#N)
    in_progress_raw = [t for t in raw_tasks if t.status.value == "in_progress"]
    latest_run_by_task: dict[str, dict[str, Any]] = {}
    if in_progress_raw:
        with db._tx() as conn:
            for t in in_progress_raw:
                row = conn.execute(
                    "SELECT branch, files_changed_json, started_at, status FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1",
                    (t.id,),
                ).fetchone()
                if row:
                    latest_run_by_task[t.id] = {
                        "branch": str(row["branch"] or ""),
                        "files_changed": json.loads(row["files_changed_json"] or "[]"),
                        "started_at": str(row["started_at"] or ""),
                        "status": str(row["status"] or ""),
                    }
    active_workers: list[dict[str, Any]] = []
    for slot in range(1, max(1, cfg.team.parallel_workers) + 1):
        t = in_progress_raw[slot - 1] if slot - 1 < len(in_progress_raw) else None
        run_info = latest_run_by_task.get(t.id, {}) if t else {}
        active_workers.append(
            {
                "slot": slot,
                "active": t is not None,
                "task_id": t.id if t else "",
                "task_title": t.title if t else "",
                "branch": run_info.get("branch", ""),
                "scope_files": list(t.scope_files) if t else [],
                "files_changed": list(run_info.get("files_changed", [])),
                "started_at": run_info.get("started_at", t.updated_at if t else ""),
            }
        )

    return {
        "project": {
            "name": cfg.project.name,
            "domain_goal": cfg.project.domain_goal,
            "base_branch": cfg.project.base_branch,
            "repo_path": str(repo_path),
            "mode": cfg.team.mode,
            "parallel_workers": cfg.team.parallel_workers,
            "judge_reviewers": cfg.team.judge_reviewers,
            "merge_strategy": cfg.merge.strategy,
            "sandbox_enabled": cfg.sandbox.enabled,
            "harnesses": {
                "scout": cfg.team.scout.harness,
                "implementer": cfg.team.implementer.harness,
                "judge": cfg.team.judge.harness,
                "judge2": cfg.team.judge2.harness,
            },
            "models": {
                "scout": cfg.team.scout.model,
                "implementer": cfg.team.implementer.model,
                "judge": cfg.team.judge.model,
                "judge2": cfg.team.judge2.model,
            },
        },
        "state": state,
        "budget": budget.to_dict(),
        "usage_by_role": db.query_usage_by_role(since_24h),
        "token_breakdown": db.query_agent_token_breakdown(
            window_hours=cfg.budget.window_hours, timeline_hours=12
        ),
        "active_workers": active_workers,
        "tasks": tasks,
        "events": db.recent_events(limit=40),
    }


def make_dashboard_server(
    repo_path: Path | None = None,
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    desktop_mode: bool = False,
    folder_picker: Any | None = None,
) -> ThreadingHTTPServer:
    daemon_pool = DaemonPool()
    tick_lock = threading.Lock()
    tick_orchs: dict[str, FactoryOrchestrator] = {}
    active_ref: list[Path | None] = [None]
    if repo_path is not None:
        rp = repo_path.expanduser().resolve()
        active_ref[0] = rp
        rp_str = str(rp)
        is_temp_dir = (
            "/var/folders/" in rp_str
            or "/pytest-" in rp_str
            or rp_str.startswith(("/tmp/", "/private/tmp/", "/private/var/folders/"))
        )
        if not is_temp_dir and rp.is_dir() and config_path(rp).is_file():
            try:
                register_repo(rp, set_active=True)
            except Exception:
                pass
    else:
        reg = load_registry()
        cand = reg.get("active_repo") or (reg["repos"][0]["path"] if reg["repos"] else "")
        if cand and Path(cand).is_dir():
            active_ref[0] = Path(cand).resolve()

    def _attach_runtime_meta(payload: dict[str, Any]) -> dict[str, Any]:
        payload["host_telemetry"] = sample_host_telemetry().to_dict()
        # Ordered attention queue (worst-first: awaiting_answer > awaiting_review > failed)
        tasks_list = payload.get("tasks") or []
        attn_items: list[dict[str, Any]] = []
        for t in tasks_list:
            st = str(t.get("status", ""))
            if st == TaskStatus.AWAITING_ANSWER.value:
                attn_items.append(
                    {"task_id": t.get("id", ""), "status": st, "title": t.get("title", ""), "urgency": "blocked"}
                )
        for t in tasks_list:
            st = str(t.get("status", ""))
            if st == TaskStatus.AWAITING_REVIEW.value:
                attn_items.append(
                    {"task_id": t.get("id", ""), "status": st, "title": t.get("title", ""), "urgency": "review"}
                )
        for t in tasks_list:
            st = str(t.get("status", ""))
            if st == TaskStatus.FAILED.value:
                attn_items.append(
                    {"task_id": t.get("id", ""), "status": st, "title": t.get("title", ""), "urgency": "failed"}
                )
        f_state = str(payload.get("factory_state", ""))
        highest = "none"
        if f_state == FactoryState.CIRCUIT_OPEN.value or any(x["urgency"] == "blocked" for x in attn_items):
            highest = "blocked"
        elif any(x["urgency"] == "review" for x in attn_items):
            highest = "review"
        elif attn_items:
            highest = "failed"
        payload["attention"] = {
            "count": len(attn_items),
            "highest": highest,
            "items": attn_items,
        }
        return payload

    pr_sync_lock = threading.Lock()
    pr_sync_last: dict[str, float] = {}
    pr_sync_inflight: set[str] = set()

    def _maybe_trigger_bg_pr_sync(rp: Path, payload: dict[str, Any]) -> None:
        """Auto-sync open GitHub PRs in the background even when factory is paused or busy."""
        tasks_list = payload.get("tasks") or []
        has_open_pr = any(
            str(t.get("status", "")) == TaskStatus.AWAITING_REVIEW.value
            and str(t.get("review_ref", "")).startswith(("http://", "https://"))
            for t in tasks_list
        )
        if not has_open_pr:
            return
        key = str(rp)
        now = time.monotonic()
        with pr_sync_lock:
            if key in pr_sync_inflight:
                return
            if (now - pr_sync_last.get(key, 0.0)) < 15.0:
                return
            pr_sync_inflight.add(key)
            pr_sync_last[key] = now

        def _worker() -> None:
            try:
                FactoryOrchestrator(rp)._sync_github_prs()
            except Exception:
                pass
            finally:
                with pr_sync_lock:
                    pr_sync_inflight.discard(key)

        threading.Thread(target=_worker, name="rice-paddy-pr-sync", daemon=True).start()

    def _safe_payload(rp: Path | None) -> dict[str, Any]:
        if rp is None or not rp.is_dir() or not config_path(rp).is_file():
            p = _build_empty_payload(rp)
            p["desktop_mode"] = desktop_mode
            p["daemon_running"] = False
            return _attach_runtime_meta(p)
        payload = _build_payload(rp)
        payload["uninitialized"] = False
        payload["desktop_mode"] = desktop_mode
        payload["daemon_running"] = daemon_pool.is_running(rp)
        _maybe_trigger_bg_pr_sync(rp, payload)
        return _attach_runtime_meta(payload)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return  # Keep terminal output quiet

        def _active_repo(self) -> Path | None:
            return active_ref[0]

        def _require_repo(self) -> Path | None:
            rp = active_ref[0]
            if rp is None or not rp.is_dir() or not config_path(rp).is_file():
                self._send_json(
                    {"error": "No initialized repository selected.", "uninitialized": True},
                    HTTPStatus.BAD_REQUEST,
                )
                return None
            return rp

        def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(data).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/" or path == "/index.html":
                html = (STATIC_DIR / "index.html").read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
                return

            if path in STATIC_ASSETS:
                filename, content_type = STATIC_ASSETS[path]
                asset_path = STATIC_DIR / filename
                if not asset_path.is_file():
                    self._send_json({"error": "Asset not found"}, HTTPStatus.NOT_FOUND)
                    return
                data = asset_path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(data)
                return

            if path == "/api/repos":
                rp = self._active_repo()
                self._send_json(
                    {
                        "active_repo": str(rp) if rp else "",
                        "projects_dir": str(default_projects_dir()),
                        "desktop_mode": desktop_mode,
                        "can_browse_native": bool(folder_picker) or sys.platform == "darwin",
                        "profiles": sorted(PROFILES.keys()),
                        "harnesses": sorted(ADAPTERS.keys()),
                        "repos": summarize_registered_repos(
                            active_repo=rp, daemon_pool=daemon_pool
                        ),
                    }
                )
                return

            if path == "/api/repos/inspect":
                qs = parse_qs(parsed.query)
                raw_p = (qs.get("path") or [""])[0].strip()
                if not raw_p:
                    self._send_json({"error": "path query param required"}, HTTPStatus.BAD_REQUEST)
                    return
                self._send_json(inspect_repo_candidate(Path(raw_p)))
                return

            if path == "/api/usage/timeseries":
                qs = parse_qs(parsed.query)
                scope = (qs.get("scope") or ["global"])[0]
                rng = (qs.get("range") or ["7d"])[0]
                self._send_json(
                    query_usage_timeseries(
                        scope=scope,
                        range_key=rng,
                        active_repo=self._active_repo(),
                    )
                )
                return

            if path == "/api/status":
                self._send_json(_safe_payload(self._active_repo()))
                return

            if path == "/api/events":
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                try:
                    while True:
                        payload = json.dumps(_safe_payload(self._active_repo()))
                        self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                        self.wfile.flush()
                        time.sleep(2.0)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    return
                return

            resolved_repo = self._require_repo()
            if resolved_repo is None:
                return

            if path.startswith("/api/unit/"):
                role = path.split("/api/unit/", 1)[1].strip("/").lower()
                if role not in ("scout", "implementer", "verifier", "judge"):
                    self._send_json({"error": f"Unknown unit role: {role}"}, HTTPStatus.NOT_FOUND)
                    return
                qs = parse_qs(parsed.query)
                worker_idx: int | None = None
                if "worker" in qs and qs["worker"]:
                    try:
                        worker_idx = max(1, min(6, int(qs["worker"][0])))
                    except ValueError:
                        worker_idx = None
                unit_payload = _build_unit_detail(resolved_repo, role, worker_index=worker_idx)
                try:
                    cfg_sk = load_config(resolved_repo)
                    reg = discover_skills(resolved_repo, cfg_sk.skills)
                    eq = get_role_skill_slugs(cfg_sk.skills, role)
                    unit_payload["skills"] = {
                        "enabled": cfg_sk.skills.enabled,
                        "equipped": eq,
                        "available": [sk.to_dict() for sk in reg.values()],
                    }
                except Exception:
                    unit_payload["skills"] = {"enabled": False, "equipped": [], "available": []}
                self._send_json(unit_payload)
                return

            if path == "/api/skills":
                cfg_sk = load_config(resolved_repo)
                reg = discover_skills(resolved_repo, cfg_sk.skills)
                self._send_json(
                    {
                        "enabled": cfg_sk.skills.enabled,
                        "roles": {r: get_role_skill_slugs(cfg_sk.skills, r) for r in VALID_ROLES},
                        "skills": [sk.to_dict() for sk in reg.values()],
                    }
                )
                return

            if path == "/api/brief":
                self._send_json(_build_tech_lead_brief(resolved_repo))
                return

            if path == "/api/village":
                self._send_json(_build_village_map(resolved_repo))
                return

            if path == "/api/skills":
                cfg_sk = load_config(resolved_repo)
                if "enabled" in body:
                    cfg_sk.skills.enabled = bool(body["enabled"])
                role_in = str(body.get("role", "")).strip().lower()
                slug_in = str(body.get("slug", "")).strip().lower()
                if role_in and slug_in:
                    if role_in not in VALID_ROLES:
                        self._send_json({"error": f"Unknown role: {role_in}"}, HTTPStatus.BAD_REQUEST)
                        return
                    cur = list(cfg_sk.skills.roles.get(role_in, []))
                    want = bool(body.get("equipped", True))
                    if want and slug_in not in cur:
                        cur.append(slug_in)
                    elif not want:
                        cur = [s for s in cur if s != slug_in]
                    cfg_sk.skills.roles[role_in] = cur
                    db.log_event(
                        "skills_updated",
                        f"{'Equipped' if want else 'Unequipped'} skill `{slug_in}` on {role_in}.",
                        meta={"role": role_in, "slug": slug_in, "equipped": want},
                    )
                config_path(resolved_repo).write_text(render_config_toml(cfg_sk), encoding="utf-8")
                reg = discover_skills(resolved_repo, cfg_sk.skills)
                self._send_json(
                    {
                        "enabled": cfg_sk.skills.enabled,
                        "roles": {r: get_role_skill_slugs(cfg_sk.skills, r) for r in VALID_ROLES},
                        "skills": [sk.to_dict() for sk in reg.values()],
                    }
                )
                return

            if path == "/api/config/team":
                cfg = load_config(resolved_repo)
                self._send_json(
                    {
                        "harnesses": sorted(ADAPTERS.keys()),
                        "model_presets": MODEL_PRESETS,
                        "models_by_harness": MODELS_BY_HARNESS,
                        "scaling": {
                            "mode": cfg.team.mode,
                            "parallel_workers": cfg.team.parallel_workers,
                            "judge_reviewers": cfg.team.judge_reviewers,
                        },
                        "limits": {
                            "window_hours": cfg.budget.window_hours,
                            "max_tokens_per_window": cfg.budget.max_tokens_per_window,
                            "max_requests_per_window": cfg.budget.max_requests_per_window,
                            "max_tokens_per_task": cfg.budget.max_tokens_per_task,
                            "max_usd_per_day": cfg.budget.max_usd_per_day,
                            "soft_throttle_ratio": cfg.budget.soft_throttle_ratio,
                            "max_diff_lines": cfg.verification.max_diff_lines,
                            "max_files_changed": cfg.verification.max_files_changed,
                        },
                        "roles": {
                            "scout": {
                                "harness": cfg.team.scout.harness,
                                "model": cfg.team.scout.model,
                                "economy_model": cfg.team.scout.economy_model,
                                "thinking": cfg.team.scout.thinking,
                            },
                            "implementer": {
                                "harness": cfg.team.implementer.harness,
                                "model": cfg.team.implementer.model,
                                "economy_model": cfg.team.implementer.economy_model,
                                "thinking": cfg.team.implementer.thinking,
                            },
                            "judge": {
                                "harness": cfg.team.judge.harness,
                                "model": cfg.team.judge.model,
                                "economy_model": cfg.team.judge.economy_model,
                                "thinking": cfg.team.judge.thinking,
                            },
                            "judge2": {
                                "harness": cfg.team.judge2.harness,
                                "model": cfg.team.judge2.model,
                                "economy_model": cfg.team.judge2.economy_model,
                                "thinking": cfg.team.judge2.thinking,
                            },
                        },
                    }
                )
                return

            if path == "/api/tasks":
                db = FactoryDB(db_path(resolved_repo))
                self._send_json({"tasks": [asdict(t) for t in db.list_tasks(limit=100)]})
                return

            if path.startswith("/api/tasks/"):
                task_id = path.split("/api/tasks/", 1)[1].strip("/")
                db = FactoryDB(db_path(resolved_repo))
                task = db.get_task(task_id)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                runs = db.list_runs_for_task(task_id)
                self._send_json({"task": asdict(task), "runs": runs})
                return

            if path == "/api/budget":
                cfg = load_config(resolved_repo)
                db = FactoryDB(db_path(resolved_repo))
                snap = BudgetManager(db, cfg.budget).snapshot()
                since_24h = (
                    datetime.now(timezone.utc) - timedelta(hours=24)
                ).replace(microsecond=0).isoformat()
                self._send_json(
                    {
                        "budget": snap.to_dict(),
                        "by_role": db.query_usage_by_role(since_24h),
                        "token_breakdown": db.query_agent_token_breakdown(
                            window_hours=cfg.budget.window_hours, timeline_hours=12
                        ),
                        "ledger": db.recent_ledger(limit=30),
                    }
                )
                return

            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path

            try:
                body = self._read_json_body()
            except json.JSONDecodeError:
                self._send_json({"error": "Invalid JSON body"}, HTTPStatus.BAD_REQUEST)
                return

            if path == "/api/repos/browse":
                picked = folder_picker() if callable(folder_picker) else _pick_folder_native()
                if not picked:
                    self._send_json({"cancelled": True})
                    return
                info = inspect_repo_candidate(Path(picked))
                info["cancelled"] = False
                self._send_json(info)
                return

            if path == "/api/repos/select":
                raw_p = str(body.get("path", "")).strip()
                if not raw_p:
                    self._send_json({"error": "path is required"}, HTTPStatus.BAD_REQUEST)
                    return
                target = Path(raw_p).expanduser().resolve()
                if not target.is_dir():
                    self._send_json({"error": f"Directory not found: {target}"}, HTTPStatus.NOT_FOUND)
                    return
                if not config_path(target).is_file():
                    self._send_json(
                        {
                            "ok": False,
                            "needs_setup": True,
                            "candidate": inspect_repo_candidate(target),
                        }
                    )
                    return
                active_ref[0] = target
                register_repo(target, set_active=True)
                self._send_json(
                    {
                        "ok": True,
                        "active_repo": str(target),
                        "repos": summarize_registered_repos(
                            active_repo=target, daemon_pool=daemon_pool
                        ),
                    }
                )
                return

            if path == "/api/repos/setup":
                raw_p = str(body.get("path", "")).strip()
                if not raw_p:
                    self._send_json({"error": "path is required"}, HTTPStatus.BAD_REQUEST)
                    return
                raw_cmds = body.get("commands")
                cmds_list: list[str] | None = None
                if isinstance(raw_cmds, list):
                    cmds_list = [str(c).strip() for c in raw_cmds if str(c).strip()]
                elif isinstance(raw_cmds, str):
                    cmds_list = [ln.strip() for ln in raw_cmds.splitlines() if ln.strip()]
                try:
                    result = setup_repo_for_factory(
                        Path(raw_p),
                        harness=str(body.get("harness", "")).strip() or None,
                        domain_goal=str(body.get("domain_goal", "")).strip() or None,
                        commands=cmds_list,
                        profile=str(body.get("profile", "auto")).strip() or "auto",
                        spec_text=str(body.get("spec_text", "")).strip() or None,
                        scaffold_skills=bool(body.get("scaffold_skills", True)),
                        create_dir=bool(body.get("create_dir", False)),
                        force=bool(body.get("force", False)),
                    )
                except Exception as exc:
                    self._send_json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)
                    return
                target = Path(result["path"])
                active_ref[0] = target
                result["repos"] = summarize_registered_repos(
                    active_repo=target, daemon_pool=daemon_pool
                )
                self._send_json(result, HTTPStatus.CREATED)
                return

            if path == "/api/repos/remove":
                raw_p = str(body.get("path", "")).strip()
                if not raw_p:
                    self._send_json({"error": "path is required"}, HTTPStatus.BAD_REQUEST)
                    return
                target = Path(raw_p).expanduser().resolve()
                daemon_pool.stop(target)
                reg = unregister_repo(target)
                if active_ref[0] and active_ref[0].resolve() == target:
                    nxt = reg.get("active_repo", "")
                    active_ref[0] = Path(nxt).resolve() if (nxt and Path(nxt).is_dir()) else None
                self._send_json(
                    {
                        "ok": True,
                        "active_repo": str(active_ref[0]) if active_ref[0] else "",
                        "repos": summarize_registered_repos(
                            active_repo=active_ref[0], daemon_pool=daemon_pool
                        ),
                    }
                )
                return

            if path == "/api/repos/daemon":
                raw_p = str(body.get("path", "")).strip()
                target = Path(raw_p).expanduser().resolve() if raw_p else self._active_repo()
                if target is None or not config_path(target).is_file():
                    self._send_json({"error": "No initialized repo selected"}, HTTPStatus.BAD_REQUEST)
                    return
                act = str(body.get("action", "start")).strip().lower()
                if act == "stop":
                    daemon_pool.stop(target)
                else:
                    daemon_pool.start(target)
                self._send_json(
                    {
                        "ok": True,
                        "path": str(target),
                        "daemon_running": daemon_pool.is_running(target),
                    }
                )
                return

            if path == "/api/app/update":
                self._send_json(_run_app_self_update())
                return

            resolved_repo = self._require_repo()
            if resolved_repo is None:
                return

            if path == "/api/tasks/clear-compost":
                db = FactoryDB(db_path(resolved_repo))
                cleared = db.clear_failed_tasks()
                if cleared:
                    db.log_event(
                        "compost_cleared",
                        f"Dismissed {cleared} failed task(s) from Compost.",
                        meta={"cleared": cleared},
                    )
                self._send_json({"ok": True, "cleared": cleared})
                return

            if path == "/api/tasks/clear-harvested":
                db = FactoryDB(db_path(resolved_repo))
                prev_cutoff = db.get_kv("harvested_cleared_at", "")
                visible_merged = sum(
                    1
                    for t in db.list_tasks(limit=500)
                    if t.status.value == "merged" and (not prev_cutoff or t.updated_at > prev_cutoff)
                )
                now_iso = utc_now_iso()
                db.set_kv("harvested_cleared_at", now_iso)
                if visible_merged:
                    db.log_event(
                        "harvested_cleared",
                        f"Archived {visible_merged} merged task(s) from Harvested board (history preserved).",
                        meta={"cleared": visible_merged, "cutoff": now_iso},
                    )
                self._send_json({"ok": True, "cleared": visible_merged, "cutoff": now_iso})
                return

            if path.startswith("/api/tasks/") and path.endswith("/dismiss"):
                task_id = path[len("/api/tasks/") : -len("/dismiss")].strip("/")
                db = FactoryDB(db_path(resolved_repo))
                task = db.dismiss_task(task_id)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                db.log_event("task_dismissed", f"Dismissed {task_id} from Compost.", meta={"task_id": task_id})
                self._send_json({"ok": True, "task": asdict(task)})
                return

            if path.startswith("/api/tasks/") and path.endswith("/delete"):
                task_id = path[len("/api/tasks/") : -len("/delete")].strip("/")
                db = FactoryDB(db_path(resolved_repo))
                deleted = db.delete_cancelled_task(task_id)
                if not deleted:
                    self._send_json(
                        {"error": "Only cancelled tasks can be removed (or task not found)."},
                        HTTPStatus.BAD_REQUEST,
                    )
                    return
                db.log_event("task_deleted", f"Removed cancelled task {task_id}.", meta={"task_id": task_id})
                self._send_json({"ok": True, "deleted": task_id})
                return

            if path.startswith("/api/tasks/") and path.endswith("/retry"):
                task_id = path[len("/api/tasks/") : -len("/retry")].strip("/")
                feedback = str(body.get("feedback", "")).strip()
                db = FactoryDB(db_path(resolved_repo))
                task = db.requeue_task_with_feedback(task_id, feedback)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                db.set_kv("consecutive_failures", "0")
                if db.get_kv("factory_state") == FactoryState.CIRCUIT_OPEN.value:
                    db.set_kv("factory_state", FactoryState.IDLE.value)
                db.log_event(
                    "human_retry",
                    f"Sent {task_id} back to Implementer" + (f": {feedback[:120]}" if feedback else ""),
                    meta={"task_id": task_id},
                )
                self._send_json({"ok": True, "task": asdict(task)})
                return

            if path.startswith("/api/tasks/") and path.endswith("/answer"):
                task_id = path[len("/api/tasks/") : -len("/answer")].strip("/")
                answer = str(body.get("answer", "")).strip()
                if not answer:
                    self._send_json({"error": "answer is required"}, HTTPStatus.BAD_REQUEST)
                    return
                db = FactoryDB(db_path(resolved_repo))
                task = db.answer_task_question(task_id, answer)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                db.log_event(
                    "human_answer",
                    f"Answered {task_id} and re-queued: {answer[:140]}",
                    meta={"task_id": task_id},
                )
                self._send_json({"ok": True, "task": asdict(task)})
                return

            if path.startswith("/api/tasks/") and path.endswith("/complete-review"):
                task_id = path[len("/api/tasks/") : -len("/complete-review")].strip("/")
                orch = FactoryOrchestrator(resolved_repo)
                task = orch.db.get_task(task_id)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                if task.status != TaskStatus.AWAITING_REVIEW:
                    self._send_json(
                        {"error": f"Task {task_id} is not awaiting review (status={task.status.value})"},
                        HTTPStatus.BAD_REQUEST,
                    )
                    return
                try:
                    latest_ref = orch.git.sync_base_branch()
                    sha = orch.git.head_sha(latest_ref)
                except Exception:
                    sha = "merged"
                orch.db.set_kv("consecutive_failures", "0")
                orch.db.mark_task_merged(task_id, sha)
                orch.db.log_event(
                    "pr_merged",
                    f"Marked {task_id} as reviewed & merged by owner ({task.review_ref or sha[:8]}): {task.title}",
                    meta={"task_id": task_id, "pr_url": task.review_ref, "commit": sha},
                )
                try:
                    from .codebase_guide import refresh_codebase_guide
                    from .repo_map import refresh_repo_map

                    refresh_repo_map(resolved_repo)
                    refresh_codebase_guide(resolved_repo)
                except Exception:
                    pass
                self._send_json({"ok": True, "task_id": task_id, "commit": sha})
                return

            if path.startswith("/api/tasks/") and path.endswith("/approve"):
                task_id = path[len("/api/tasks/") : -len("/approve")].strip("/")
                orch = FactoryOrchestrator(resolved_repo)
                task = orch.db.get_task(task_id)
                if task is None:
                    self._send_json({"error": "Task not found"}, HTTPStatus.NOT_FOUND)
                    return
                if not task.review_ref.startswith("branch:"):
                    self._send_json(
                        {"error": f"Task has no local review branch ({task.review_ref})"},
                        HTTPStatus.BAD_REQUEST,
                    )
                    return
                branch = task.review_ref.split("branch:", 1)[1].strip()
                try:
                    from .git_ops import _git

                    cur = _git(resolved_repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
                    if cur != orch.cfg.project.base_branch:
                        _git(resolved_repo, ["checkout", orch.cfg.project.base_branch])
                    _git(
                        resolved_repo,
                        [
                            "-c",
                            "user.name=Rice Paddy",
                            "-c",
                            "user.email=rice-paddy@local",
                            "merge",
                            "--no-edit",
                            branch,
                        ],
                    )
                    sha = _git(resolved_repo, ["rev-parse", "HEAD"]).stdout.strip()
                    _git(resolved_repo, ["branch", "-D", branch], check=False)
                    orch.db.mark_task_merged(task_id, sha)
                    from .codebase_guide import refresh_codebase_guide
                    from .repo_map import refresh_repo_map

                    refresh_repo_map(resolved_repo)
                    refresh_codebase_guide(resolved_repo)
                    orch.db.log_event("human_merge", f"Approved & merged {task_id} ({sha[:8]})")
                    self._send_json({"ok": True, "commit": sha})
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.CONFLICT)
                return

            if path == "/api/tasks":
                title = str(body.get("title", "")).strip()
                if not title:
                    self._send_json({"error": "title is required"}, HTTPStatus.BAD_REQUEST)
                    return
                desc = str(body.get("description", "")).strip() or title
                raw_crit = body.get("acceptance_criteria") or ["All deterministic verification checks pass."]
                if isinstance(raw_crit, str):
                    criteria = [c.strip() for c in raw_crit.splitlines() if c.strip()]
                else:
                    criteria = [str(c).strip() for c in raw_crit if str(c).strip()]
                priority = max(1, min(100, int(body.get("priority", 80))))
                cfg = load_config(resolved_repo)
                db = FactoryDB(db_path(resolved_repo))
                task = db.enqueue_task(
                    title=title,
                    description=desc,
                    acceptance_criteria=criteria,
                    priority=priority,
                    source="human",
                    max_attempts=cfg.team.max_attempts_per_task,
                    deduplicate=False,
                )
                assert task is not None
                db.log_event("enqueue", f"Enqueued via dashboard: {task.title}", meta={"task_id": task.id})
                self._send_json({"task": asdict(task)}, HTTPStatus.CREATED)
                return

            if path == "/api/skills":
                cfg_sk = load_config(resolved_repo)
                if "enabled" in body:
                    cfg_sk.skills.enabled = bool(body["enabled"])
                role_in = str(body.get("role", "")).strip().lower()
                slug_in = str(body.get("slug", "")).strip().lower()
                if role_in and slug_in:
                    if role_in not in VALID_ROLES:
                        self._send_json({"error": f"Unknown role: {role_in}"}, HTTPStatus.BAD_REQUEST)
                        return
                    cur = list(cfg_sk.skills.roles.get(role_in, []))
                    want = bool(body.get("equipped", True))
                    if want and slug_in not in cur:
                        cur.append(slug_in)
                    elif not want:
                        cur = [s for s in cur if s != slug_in]
                    cfg_sk.skills.roles[role_in] = cur
                    db.log_event(
                        "skills_updated",
                        f"{'Equipped' if want else 'Unequipped'} skill `{slug_in}` on {role_in}.",
                        meta={"role": role_in, "slug": slug_in, "equipped": want},
                    )
                config_path(resolved_repo).write_text(render_config_toml(cfg_sk), encoding="utf-8")
                reg = discover_skills(resolved_repo, cfg_sk.skills)
                self._send_json(
                    {
                        "enabled": cfg_sk.skills.enabled,
                        "roles": {r: get_role_skill_slugs(cfg_sk.skills, r) for r in VALID_ROLES},
                        "skills": [sk.to_dict() for sk in reg.values()],
                    }
                )
                return

            if path == "/api/config/team":
                roles_in = body.get("roles") or {}
                scaling_in = body.get("scaling") or {}
                limits_in = body.get("limits") or {}
                all_harness = str(body.get("all_harness", "")).strip().lower()
                if (
                    not isinstance(roles_in, dict)
                    or not isinstance(scaling_in, dict)
                    or not isinstance(limits_in, dict)
                ):
                    self._send_json(
                        {"error": "roles, scaling, and limits must be objects"},
                        HTTPStatus.BAD_REQUEST,
                    )
                    return
                cfg = load_config(resolved_repo)
                role_map = {
                    "scout": cfg.team.scout,
                    "implementer": cfg.team.implementer,
                    "judge": cfg.team.judge,
                    "judge2": cfg.team.judge2,
                }
                summary_parts: list[str] = []
                if all_harness:
                    if all_harness not in ADAPTERS:
                        self._send_json(
                            {"error": f"Unknown harness '{all_harness}'"},
                            HTTPStatus.BAD_REQUEST,
                        )
                        return
                    for role_cfg in role_map.values():
                        if role_cfg.harness != all_harness:
                            role_cfg.harness = all_harness
                            # Clear incompatible model override when switching harness
                            role_cfg.model = ""
                            role_cfg.economy_model = ""
                    summary_parts.append(f"all_harness={all_harness}")
                if "parallel_workers" in scaling_in:
                    cfg.team.parallel_workers = max(1, min(6, int(scaling_in["parallel_workers"])))
                if "judge_reviewers" in scaling_in:
                    cfg.team.judge_reviewers = max(1, min(2, int(scaling_in["judge_reviewers"])))
                cfg.team.mode = (
                    "scaled"
                    if (cfg.team.parallel_workers > 1 or cfg.team.judge_reviewers > 1)
                    else "lean"
                )
                cfg.team.second_judge_on_scaled = cfg.team.judge_reviewers >= 2
                summary_parts.append(
                    f"scale={cfg.team.parallel_workers}w/{cfg.team.judge_reviewers}j"
                )
                if limits_in:
                    if "window_hours" in limits_in:
                        cfg.budget.window_hours = max(0.5, min(168.0, float(limits_in["window_hours"])))
                    if "max_tokens_per_window" in limits_in:
                        cfg.budget.max_tokens_per_window = max(10_000, int(limits_in["max_tokens_per_window"]))
                    if "max_requests_per_window" in limits_in:
                        cfg.budget.max_requests_per_window = max(5, int(limits_in["max_requests_per_window"]))
                    if "max_tokens_per_task" in limits_in:
                        cfg.budget.max_tokens_per_task = max(10_000, int(limits_in["max_tokens_per_task"]))
                    if "max_usd_per_day" in limits_in:
                        cfg.budget.max_usd_per_day = max(1.0, float(limits_in["max_usd_per_day"]))
                    if "soft_throttle_ratio" in limits_in:
                        cfg.budget.soft_throttle_ratio = max(0.1, min(1.0, float(limits_in["soft_throttle_ratio"])))
                    if "max_diff_lines" in limits_in:
                        cfg.verification.max_diff_lines = max(0, int(limits_in["max_diff_lines"]))
                    if "max_files_changed" in limits_in:
                        cfg.verification.max_files_changed = max(0, int(limits_in["max_files_changed"]))
                    summary_parts.append(
                        f"limits={cfg.budget.max_tokens_per_window // 1000}k/{cfg.budget.window_hours:g}h,"
                        f"{cfg.budget.max_requests_per_window}req,"
                        f"{cfg.budget.max_tokens_per_task // 1000}k/task,"
                        f"{cfg.verification.max_diff_lines}diff"
                    )
                for role_name, role_cfg in role_map.items():
                    upd = roles_in.get(role_name)
                    if not isinstance(upd, dict):
                        continue
                    if "harness" in upd:
                        h_val = str(upd["harness"]).strip().lower()
                        if h_val not in ADAPTERS:
                            self._send_json(
                                {"error": f"Unknown harness '{h_val}' for {role_name}"},
                                HTTPStatus.BAD_REQUEST,
                            )
                            return
                        role_cfg.harness = h_val
                    if "model" in upd:
                        role_cfg.model = str(upd["model"]).strip()
                    if "economy_model" in upd:
                        role_cfg.economy_model = str(upd["economy_model"]).strip()
                    if "thinking" in upd:
                        role_cfg.thinking = str(upd["thinking"]).strip()
                    summary_parts.append(
                        f"{role_name}={role_cfg.harness}:{role_cfg.model or 'default'}"
                    )
                cpath = config_path(resolved_repo)
                tmp = cpath.with_suffix(".toml.tmp")
                tmp.write_text(render_config_toml(cfg), encoding="utf-8")
                tmp.replace(cpath)
                db = FactoryDB(db_path(resolved_repo))
                # If raised limits clear a throttled state, immediately un-throttle
                if limits_in and db.get_kv("factory_state") == FactoryState.THROTTLED.value:
                    snap = BudgetManager(db, cfg.budget).snapshot()
                    if not snap.exhausted:
                        db.set_kv("factory_state", FactoryState.IDLE.value)
                        db.set_kv("cooldown_until", "")
                db.log_event(
                    "config",
                    f"Staged config in {cpath.name} ({', '.join(summary_parts)}) — active next cycle",
                )
                self._send_json({"ok": True, "summary": ", ".join(summary_parts)})
                return

            if path == "/api/supervisor":
                message = str(body.get("message", "")).strip()
                if not message:
                    self._send_json({"error": "message is required"}, HTTPStatus.BAD_REQUEST)
                    return
                orch = FactoryOrchestrator(resolved_repo)
                result = orch.intake(message)
                self._send_json(result, HTTPStatus.OK if result["ok"] else HTTPStatus.BAD_GATEWAY)
                return

            if path == "/api/control":
                action = str(body.get("action", "")).strip().lower()
                db = FactoryDB(db_path(resolved_repo))
                if action == "pause":
                    db.set_kv("factory_state", FactoryState.PAUSED.value)
                    db.set_kv("active_task_id", "")
                    db.set_kv("active_phase", "")
                    daemon_pool.stop(resolved_repo)
                    with tick_lock:
                        active_tick = tick_orchs.pop(str(resolved_repo), None)
                    if active_tick is not None:
                        active_tick.request_stop()
                    # If no live orchestrator holds the lock, reconcile any stale in_progress tasks immediately
                    try:
                        FactoryOrchestrator(resolved_repo).reconcile(refresh_docs=False)
                        db.set_kv("factory_state", FactoryState.PAUSED.value)
                    except Exception:
                        pass
                    db.log_event("control", "Paused via dashboard")
                    self._send_json({"ok": True, "action": "paused", "daemon_running": False})
                    return
                if action == "resume":
                    db.set_kv("factory_state", FactoryState.IDLE.value)
                    db.set_kv("cooldown_until", "")
                    db.clear_scout_pause()
                    if desktop_mode:
                        daemon_pool.start(resolved_repo)
                    db.log_event("control", "Resumed via dashboard")
                    self._send_json(
                        {
                            "ok": True,
                            "action": "resumed",
                            "daemon_running": daemon_pool.is_running(resolved_repo),
                        }
                    )
                    return
                if action == "reset":
                    db.set_kv("factory_state", FactoryState.IDLE.value)
                    db.set_kv("consecutive_failures", "0")
                    db.set_kv("cooldown_until", "")
                    db.clear_scout_pause()
                    if desktop_mode:
                        daemon_pool.start(resolved_repo)
                    db.log_event("control", "Circuit breaker reset via dashboard")
                    self._send_json(
                        {
                            "ok": True,
                            "action": "reset",
                            "daemon_running": daemon_pool.is_running(resolved_repo),
                        }
                    )
                    return
                if action == "tick":
                    db.clear_scout_pause()
                    orch = FactoryOrchestrator(resolved_repo)
                    repo_key = str(resolved_repo)
                    with tick_lock:
                        tick_orchs[repo_key] = orch

                    def _run_tick() -> None:
                        try:
                            orch.run_once()
                        finally:
                            with tick_lock:
                                if tick_orchs.get(repo_key) is orch:
                                    tick_orchs.pop(repo_key, None)

                    threading.Thread(target=_run_tick, daemon=True).start()
                    self._send_json({"ok": True, "action": "tick_started"})
                    return
                self._send_json({"error": f"Unknown action: {action}"}, HTTPStatus.BAD_REQUEST)
                return

            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)

    class _QuietThreadingHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

        def handle_error(self, request: Any, client_address: Any) -> None:
            import sys

            exc = sys.exc_info()[1]
            if isinstance(
                exc,
                (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError),
            ):
                return
            if isinstance(exc, OSError) and getattr(exc, "errno", None) in (9, 32, 54, 57, 104):
                return
            super().handle_error(request, client_address)

    srv = _QuietThreadingHTTPServer((host, port), Handler)
    srv.daemon_pool = daemon_pool  # type: ignore[attr-defined]
    return srv


def serve_dashboard(repo_path: Path | None = None, *, host: str = "127.0.0.1", port: int = 8765) -> None:
    server = make_dashboard_server(repo_path, host=host, port=port)
    print(f"Rice Paddy Dashboard listening at http://{host}:{port} (repo: {repo_path or 'registry'})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDashboard stopped.")
    finally:
        if hasattr(server, "daemon_pool"):
            server.daemon_pool.stop_all()  # type: ignore[attr-defined]
        server.server_close()
