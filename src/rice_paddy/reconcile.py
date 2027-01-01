"""Startup crash reconciliation for Rice Paddy git worktrees, runs, and task state."""

from __future__ import annotations

import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .codebase_guide import refresh_codebase_guide
from .db import FactoryDB, utc_now_iso
from .git_ops import _GIT_ADD_EXCLUDES, GitWorktreeManager, _git
from .memory import LearningsStore
from .models import FactoryState, TaskStatus
from .repo_map import refresh_repo_map

_WORKTREE_ATTEMPT_RE = re.compile(r"^(?P<task_id>.+)-a\d+$")


@dataclass(slots=True)
class ReconcileReport:
    reset_factory_state: bool = False
    recovered_tasks: list[str] = field(default_factory=list)
    closed_stale_runs: int = 0
    aborted_merge_heads: list[str] = field(default_factory=list)
    saved_wip_worktrees: list[str] = field(default_factory=list)
    removed_orphan_worktrees: list[str] = field(default_factory=list)
    pruned_worktrees: bool = False

    def total_actions(self) -> int:
        return (
            (1 if self.reset_factory_state else 0)
            + len(self.recovered_tasks)
            + self.closed_stale_runs
            + len(self.aborted_merge_heads)
            + len(self.saved_wip_worktrees)
            + len(self.removed_orphan_worktrees)
        )

    def summary(self) -> str:
        parts: list[str] = []
        if self.reset_factory_state:
            parts.append("reset factory_state to idle")
        if self.aborted_merge_heads:
            parts.append(f"aborted {len(self.aborted_merge_heads)} lingering MERGE_HEAD(s)")
        if self.saved_wip_worktrees:
            parts.append(f"saved WIP in {len(self.saved_wip_worktrees)} worktree(s)")
        if self.removed_orphan_worktrees:
            parts.append(f"removed {len(self.removed_orphan_worktrees)} orphan worktree(s)")
        if self.closed_stale_runs:
            parts.append(f"closed {self.closed_stale_runs} stale run(s)")
        if self.recovered_tasks:
            parts.append(f"recovered {len(self.recovered_tasks)} in_progress task(s)")
        if not parts:
            return "No stale state found."
        return "Startup reconciliation: " + ", ".join(parts) + "."


def _worktree_scan_roots(repo_path: Path, git: GitWorktreeManager) -> list[Path]:
    roots: list[Path] = []
    if git.worktrees_root.is_dir():
        roots.append(git.worktrees_root)
    legacy_root = repo_path / ".factory" / "worktrees"
    if legacy_root.is_dir():
        try:
            same = legacy_root.resolve() == git.worktrees_root.resolve()
        except OSError:
            same = False
        if not same:
            roots.append(legacy_root)
    return roots


def _is_git_worktree_dir(path: Path) -> bool:
    """True only for real (non-symlink) directories containing their own `.git` entry."""
    return path.is_dir() and not path.is_symlink() and (path / ".git").exists()


def _has_merge_head(worktree_dir: Path) -> bool:
    if not _is_git_worktree_dir(worktree_dir):
        return False
    return (
        _git(worktree_dir, ["rev-parse", "--verify", "MERGE_HEAD"], check=False).returncode
        == 0
    )


def _match_in_progress_task_id(dir_name: str, in_progress_ids: set[str]) -> str | None:
    if dir_name in in_progress_ids:
        return dir_name
    match = _WORKTREE_ATTEMPT_RE.match(dir_name)
    if match:
        tid = match.group("task_id")
        if tid in in_progress_ids:
            return tid
    return None


def _abort_lingering_merge_head(worktree_dir: Path) -> None:
    if not _is_git_worktree_dir(worktree_dir):
        return
    _git(worktree_dir, ["merge", "--abort"], check=False)
    if _has_merge_head(worktree_dir):
        _git(worktree_dir, ["merge", "--quit"], check=False)
        _git(worktree_dir, ["reset", "--hard", "HEAD"], check=False)


def _save_worktree_wip_if_dirty(worktree_dir: Path) -> bool:
    if not _is_git_worktree_dir(worktree_dir):
        return False
    branch_res = _git(worktree_dir, ["rev-parse", "--abbrev-ref", "HEAD"], check=False)
    branch = branch_res.stdout.strip()
    if branch_res.returncode != 0 or not branch or branch == "HEAD":
        return False
    _git(worktree_dir, ["add", "-A", "--", *_GIT_ADD_EXCLUDES], check=False)
    has_staged = _git(worktree_dir, ["diff", "--cached", "--quiet"], check=False).returncode != 0
    if not has_staged:
        return False
    commit_res = _git(
        worktree_dir,
        [
            "-c",
            "user.name=Rice Paddy",
            "-c",
            "user.email=rice-paddy@local",
            "commit",
            "-m",
            f"wip({branch}): saved during startup crash reconciliation",
        ],
        check=False,
    )
    return commit_res.returncode == 0


def inspect_stale_state(
    repo_path: Path,
    db: FactoryDB,
    git: GitWorktreeManager,
) -> dict[str, Any]:
    """Read-only inspection of stale tasks, unfinished runs, and lingering MERGE_HEAD worktrees."""
    resolved_repo = repo_path.resolve()
    with db._tx() as conn:
        t_row = conn.execute(
            "SELECT COUNT(*) AS c FROM tasks WHERE status = ?",
            (TaskStatus.IN_PROGRESS.value,),
        ).fetchone()
        stale_tasks = int(t_row["c"]) if t_row else 0
        r_row = conn.execute(
            "SELECT COUNT(*) AS c FROM runs WHERE status = 'running' OR finished_at = ''"
        ).fetchone()
        stale_runs = int(r_row["c"]) if r_row else 0

    merge_head_worktrees: list[str] = []
    for root in _worktree_scan_roots(resolved_repo, git):
        for child in sorted(root.iterdir()):
            if _is_git_worktree_dir(child) and _has_merge_head(child):
                merge_head_worktrees.append(child.name)

    clean = stale_tasks == 0 and stale_runs == 0 and not merge_head_worktrees
    if clean:
        detail = "No stale in_progress tasks, unfinished runs, or lingering MERGE_HEAD worktrees"
    else:
        issues: list[str] = []
        if stale_tasks:
            issues.append(f"{stale_tasks} stale in_progress task(s)")
        if stale_runs:
            issues.append(f"{stale_runs} unfinished run(s)")
        if merge_head_worktrees:
            issues.append(
                f"{len(merge_head_worktrees)} lingering MERGE_HEAD worktree(s): {', '.join(merge_head_worktrees[:4])}"
            )
        detail = (
            f"Found {', '.join(issues)} "
            "(rice-paddy reconciles stale state automatically on next start)"
        )

    return {
        "clean": clean,
        "stale_in_progress_tasks": stale_tasks,
        "stale_runs": stale_runs,
        "merge_head_worktrees": merge_head_worktrees,
        "detail": detail,
    }


def reconcile_startup_state(
    repo_path: Path,
    db: FactoryDB,
    git: GitWorktreeManager,
    *,
    refresh_docs: bool = True,
) -> ReconcileReport:
    """Idempotently recover from an unclean shutdown across git worktrees and SQLite state."""
    resolved_repo = repo_path.resolve()
    report = ReconcileReport()

    # Step 1: Reset factory_state if left on 'running'
    if db.get_kv("factory_state", "") == FactoryState.RUNNING.value:
        db.set_kv("factory_state", FactoryState.IDLE.value)
        db.set_kv("active_task_id", "")
        db.set_kv("active_phase", "")
        report.reset_factory_state = True

    # Step 2: Query in_progress task IDs before cleaning worktrees so WIP can be preserved
    in_progress_ids = {
        t.id for t in db.list_tasks(status=TaskStatus.IN_PROGRESS, limit=500)
    }

    # Step 3: Reconcile lingering worktree directories under active + legacy roots
    for root in _worktree_scan_roots(resolved_repo, git):
        for child in sorted(root.iterdir()):
            if not child.is_dir() or child.is_symlink():
                continue
            if _is_git_worktree_dir(child):
                if _has_merge_head(child):
                    _abort_lingering_merge_head(child)
                    report.aborted_merge_heads.append(child.name)

                if _match_in_progress_task_id(child.name, in_progress_ids) is not None:
                    if _save_worktree_wip_if_dirty(child):
                        report.saved_wip_worktrees.append(child.name)

                _git(resolved_repo, ["worktree", "remove", "--force", str(child)], check=False)
            if child.exists():
                shutil.rmtree(child, ignore_errors=True)
            report.removed_orphan_worktrees.append(child.name)

    git.prune_worktrees()
    report.pruned_worktrees = True

    # Step 4: Close any stale unfinished runs
    now = utc_now_iso()
    with db._tx() as conn:
        cur = conn.execute(
            """
            UPDATE runs
            SET status = 'interrupted',
                finished_at = ?,
                error = 'Recovered after unclean shutdown'
            WHERE status = 'running' OR finished_at = ''
            """,
            (now,),
        )
        report.closed_stale_runs = cur.rowcount or 0

    # Step 5: Refund and requeue all in_progress tasks
    with db._tx() as conn:
        rows = conn.execute(
            "SELECT id FROM tasks WHERE status = ? ORDER BY created_at ASC",
            (TaskStatus.IN_PROGRESS.value,),
        ).fetchall()
        recovered_ids = [str(r["id"]) for r in rows]
        if recovered_ids:
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, attempts = MAX(0, attempts - 1), updated_at = ?
                WHERE status = ?
                """,
                (TaskStatus.QUEUED.value, utc_now_iso(), TaskStatus.IN_PROGRESS.value),
            )
        report.recovered_tasks = recovered_ids

    # Step 6: Refresh derived repository docs and distilled learnings
    if refresh_docs:
        refresh_repo_map(resolved_repo)
        refresh_codebase_guide(resolved_repo)
        LearningsStore(resolved_repo).distill_from_db(db)

    # Step 7: Emit a single structured reconcile event when recovery mutated state
    if report.total_actions() > 0:
        db.log_event(
            "reconcile",
            report.summary(),
            level="warn",
            meta={
                "reset_factory_state": report.reset_factory_state,
                "recovered_tasks": report.recovered_tasks,
                "closed_stale_runs": report.closed_stale_runs,
                "aborted_merge_heads": report.aborted_merge_heads,
                "saved_wip_worktrees": report.saved_wip_worktrees,
                "removed_orphan_worktrees": report.removed_orphan_worktrees,
                "pruned_worktrees": report.pruned_worktrees,
                "total_actions": report.total_actions(),
            },
        )

    return report
