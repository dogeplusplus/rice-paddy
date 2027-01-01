"""Pluggable shell backlog adapters (`.rice-paddy/adapters/backlog-sync` and `backlog-done`)."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any

_ADAPTER_SUBDIRS = (
    Path(".rice-paddy") / "adapters",
    Path(".factory") / "adapters",
)


@dataclass(frozen=True, slots=True)
class ExternalBacklogItem:
    external_id: str
    title: str
    description: str = ""
    priority: int = 80
    labels: list[str] = field(default_factory=list)
    scope_files: list[str] = field(default_factory=list)
    acceptance_criteria: list[str] = field(default_factory=list)
    url: str = ""
    auto_enqueue: bool = False


def discover_adapter(repo_path: Path, name: str) -> Path | None:
    """Locate a repository adapter script safely inside `.rice-paddy/adapters` or `.factory/adapters`."""
    if not name or "/" in name or "\\" in name or "\x00" in name or name in (".", ".."):
        return None
    if Path(name).name != name:
        return None

    try:
        repo_root = repo_path.resolve()
    except OSError:
        return None

    candidates = (name, f"{name}.sh", f"{name}.py")
    for rel_dir in _ADAPTER_SUBDIRS:
        adapters_dir = repo_path / rel_dir
        if not adapters_dir.is_dir():
            continue
        try:
            base = adapters_dir.resolve()
        except OSError:
            continue
        if not base.is_relative_to(repo_root):
            continue
        for candidate_name in candidates:
            candidate = adapters_dir / candidate_name
            try:
                if not candidate.exists():
                    continue
                resolved = candidate.resolve()
            except OSError:
                continue
            if resolved == base or not resolved.is_relative_to(base):
                continue
            if not resolved.is_file():
                continue
            if candidate.suffix.lower() not in (".sh", ".py") and not os.access(resolved, os.X_OK):
                continue
            return resolved
    return None


def _adapter_command(adapter_path: Path) -> list[str]:
    suffix = adapter_path.suffix.lower()
    if suffix == ".py":
        return [sys.executable, str(adapter_path)]
    if suffix == ".sh":
        if os.access(adapter_path, os.X_OK):
            return [str(adapter_path)]
        return ["sh", str(adapter_path)]
    return [str(adapter_path)]


def _adapter_env(repo_path: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["RICE_PADDY_REPO"] = str(repo_path.resolve())
    return env


def _normalize_str_list(raw: Any, *, allow_name_dicts: bool = False) -> list[str]:
    if isinstance(raw, str):
        cleaned = raw.strip()
        return [cleaned] if cleaned else []
    if not isinstance(raw, list):
        return []
    result: list[str] = []
    for item in raw:
        if allow_name_dicts and isinstance(item, dict) and item.get("name"):
            cleaned = str(item["name"]).strip()
        elif item is not None:
            cleaned = str(item).strip()
        else:
            cleaned = ""
        if cleaned:
            result.append(cleaned)
    return result


def _clamp_priority(raw: Any, default: int = 80) -> int:
    if raw is None or isinstance(raw, bool):
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(1, min(100, value))


def _parse_bool(raw: Any, default: bool = False) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        low = raw.strip().lower()
        if low in ("1", "true", "yes"):
            return True
        if low in ("0", "false", "no", ""):
            return False
    return bool(raw) if raw is not None else default


def _parse_backlog_payload(raw: Any, *, limit: int) -> list[ExternalBacklogItem]:
    if isinstance(raw, list):
        raw_items = raw
    elif isinstance(raw, dict) and isinstance(raw.get("items"), list):
        raw_items = raw["items"]
    else:
        return []

    items: list[ExternalBacklogItem] = []
    for entry in raw_items:
        if len(items) >= limit:
            break
        if not isinstance(entry, dict):
            continue
        title = str(entry.get("title") or "").strip()
        if not title:
            continue
        raw_id = entry.get("external_id")
        if raw_id is None:
            raw_id = entry.get("id", "")
        external_id = str(raw_id or "").strip()
        items.append(
            ExternalBacklogItem(
                external_id=external_id,
                title=title,
                description=str(entry.get("description") or "").strip(),
                priority=_clamp_priority(entry.get("priority"), default=80),
                labels=_normalize_str_list(entry.get("labels"), allow_name_dicts=True),
                scope_files=_normalize_str_list(entry.get("scope_files")),
                acceptance_criteria=_normalize_str_list(entry.get("acceptance_criteria")),
                url=str(entry.get("url") or "").strip(),
                auto_enqueue=_parse_bool(entry.get("auto_enqueue"), default=False),
            )
        )
    return items


def run_backlog_sync(
    repo_path: Path,
    *,
    timeout_seconds: float = 8.0,
    limit: int = 12,
) -> list[ExternalBacklogItem]:
    """Run the repo's `backlog-sync` adapter and return validated external backlog items."""
    if limit <= 0:
        return []
    adapter = discover_adapter(repo_path, "backlog-sync")
    if adapter is None:
        return []
    try:
        res = subprocess.run(
            _adapter_command(adapter),
            cwd=repo_path,
            env=_adapter_env(repo_path),
            timeout=timeout_seconds,
            capture_output=True,
            text=True,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if res.returncode != 0 or not (res.stdout or "").strip():
        return []
    try:
        raw = json.loads(res.stdout)
    except (json.JSONDecodeError, ValueError):
        return []
    return _parse_backlog_payload(raw, limit=limit)


def notify_backlog_done(
    repo_path: Path,
    *,
    task_id: str,
    title: str,
    external_id: str = "",
    commit_sha: str = "",
    review_ref: str = "",
    timeout_seconds: float = 8.0,
) -> bool:
    """Notify the repo's `backlog-done` adapter via stdin JSON when a task completes."""
    adapter = discover_adapter(repo_path, "backlog-done")
    if adapter is None:
        return False
    payload = json.dumps(
        {
            "task_id": task_id,
            "title": title,
            "external_id": external_id,
            "commit_sha": commit_sha,
            "review_ref": review_ref,
        }
    )
    try:
        res = subprocess.run(
            _adapter_command(adapter),
            input=payload,
            cwd=repo_path,
            env=_adapter_env(repo_path),
            timeout=timeout_seconds,
            capture_output=True,
            text=True,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return res.returncode == 0
