"""Durable SQLite (WAL mode) state store for the Rice Paddy."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .models import FactoryState, Task, TaskStatus


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def normalize_fingerprint(title: str) -> str:
    cleaned = " ".join(title.lower().strip().split())
    return hashlib.sha256(cleaned.encode("utf-8")).hexdigest()[:16]


SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS kv_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    acceptance_criteria_json TEXT NOT NULL,
    contract_checks_json TEXT NOT NULL DEFAULT '[]',
    scope_files_json TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 50,
    source TEXT NOT NULL DEFAULT 'human',
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 2,
    fingerprint TEXT NOT NULL,
    last_error TEXT NOT NULL DEFAULT '',
    merged_commit TEXT NOT NULL DEFAULT '',
    review_ref TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_priority
    ON tasks(status, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_tasks_fingerprint
    ON tasks(fingerprint);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    branch TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    status TEXT NOT NULL,
    diff_lines INTEGER NOT NULL DEFAULT 0,
    files_changed_json TEXT NOT NULL DEFAULT '[]',
    verification_passed INTEGER NOT NULL DEFAULT 0,
    verification_json TEXT NOT NULL DEFAULT '{}',
    judge_decision TEXT NOT NULL DEFAULT '',
    judge_json TEXT NOT NULL DEFAULT '{}',
    merged_commit TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at DESC);

CREATE TABLE IF NOT EXISTS token_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    estimated INTEGER NOT NULL DEFAULT 0,
    duration_seconds REAL NOT NULL DEFAULT 0.0,
    ok INTEGER NOT NULL DEFAULT 1,
    rate_limited INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_created ON token_ledger(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_task ON token_ledger(task_id);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL DEFAULT 'info',
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_created ON events(id DESC);
"""


class FactoryDB:
    """Thread-safe SQLite wrapper using short-lived connections in WAL mode."""

    def __init__(self, path: Path) -> None:
        self.path = path.resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._tx() as conn:
            conn.executescript(SCHEMA_SQL)
            # Lightweight forward-compatible column migrations for existing DBs
            cols = {
                str(r["name"])
                for r in conn.execute("PRAGMA table_info(tasks)").fetchall()
            }
            if "contract_checks_json" not in cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN contract_checks_json TEXT NOT NULL DEFAULT '[]'"
                )
            if "review_ref" not in cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN review_ref TEXT NOT NULL DEFAULT ''"
                )
            now = utc_now_iso()
            defaults = {
                "factory_state": FactoryState.IDLE.value,
                "consecutive_failures": "0",
                "cooldown_until": "",
                "baseline_test_count": "",
                "active_task_id": "",
                "active_phase": "",
                "scout_consecutive_errors": "0",
                "scout_cooldown_until": "",
                "scout_dry_fingerprint": "",
                "scout_status": "",
                "scout_reason": "",
                "scout_directions_json": "[]",
            }
            for k, v in defaults.items():
                conn.execute(
                    "INSERT OR IGNORE INTO kv_state(key, value, updated_at) VALUES (?, ?, ?)",
                    (k, v, now),
                )

    # --- KV state ---

    def get_kv(self, key: str, default: str = "") -> str:
        with self._tx() as conn:
            row = conn.execute("SELECT value FROM kv_state WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row else default

    def set_kv(self, key: str, value: str) -> None:
        with self._tx() as conn:
            conn.execute(
                """
                INSERT INTO kv_state(key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                """,
                (key, value, utc_now_iso()),
            )

    def clear_scout_pause(self) -> None:
        """Reset Scout dry-run dormancy, error streak, and cooldown so Scout can run fresh."""
        now = utc_now_iso()
        resets = {
            "scout_consecutive_errors": "0",
            "scout_cooldown_until": "",
            "scout_dry_fingerprint": "",
            "scout_status": "",
            "scout_reason": "",
            "scout_directions_json": "[]",
        }
        with self._tx() as conn:
            for k, v in resets.items():
                conn.execute(
                    """
                    INSERT INTO kv_state(key, value, updated_at) VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                    """,
                    (k, v, now),
                )

    def get_state_snapshot(self) -> dict[str, Any]:
        with self._tx() as conn:
            rows = conn.execute("SELECT key, value FROM kv_state").fetchall()
            kv = {str(r["key"]): str(r["value"]) for r in rows}
            counts = conn.execute(
                "SELECT status, COUNT(*) as c FROM tasks GROUP BY status"
            ).fetchall()
            task_counts = {str(r["status"]): int(r["c"]) for r in counts}
            try:
                scout_dirs = json.loads(kv.get("scout_directions_json", "[]") or "[]")
                if not isinstance(scout_dirs, list):
                    scout_dirs = []
            except json.JSONDecodeError:
                scout_dirs = []
            return {
                "factory_state": kv.get("factory_state", FactoryState.IDLE.value),
                "consecutive_failures": int(kv.get("consecutive_failures", "0") or 0),
                "cooldown_until": kv.get("cooldown_until", ""),
                "baseline_test_count": (
                    int(kv["baseline_test_count"])
                    if kv.get("baseline_test_count", "").isdigit()
                    else None
                ),
                "active_task_id": kv.get("active_task_id", ""),
                "active_phase": kv.get("active_phase", ""),
                "scout_status": kv.get("scout_status", ""),
                "scout_reason": kv.get("scout_reason", ""),
                "scout_directions": [str(d) for d in scout_dirs if str(d).strip()][:4],
                "scout_consecutive_errors": int(kv.get("scout_consecutive_errors", "0") or 0),
                "scout_cooldown_until": kv.get("scout_cooldown_until", ""),
                "task_counts": task_counts,
            }

    # --- Tasks ---

    def _row_to_task(self, row: sqlite3.Row) -> Task:
        return Task(
            id=str(row["id"]),
            title=str(row["title"]),
            description=str(row["description"]),
            acceptance_criteria=json.loads(row["acceptance_criteria_json"]),
            contract_checks=json.loads(row["contract_checks_json"] or "[]"),
            scope_files=json.loads(row["scope_files_json"]),
            priority=int(row["priority"]),
            source=str(row["source"]),
            status=TaskStatus(str(row["status"])),
            attempts=int(row["attempts"]),
            max_attempts=int(row["max_attempts"]),
            fingerprint=str(row["fingerprint"]),
            last_error=str(row["last_error"]),
            merged_commit=str(row["merged_commit"]),
            review_ref=str(row["review_ref"] or ""),
            created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]),
        )

    def enqueue_task(
        self,
        *,
        title: str,
        description: str,
        acceptance_criteria: list[str],
        contract_checks: list[str] | None = None,
        scope_files: list[str] | None = None,
        priority: int = 50,
        source: str = "human",
        max_attempts: int = 2,
        deduplicate: bool = True,
    ) -> Task | None:
        fp = normalize_fingerprint(title)
        now = utc_now_iso()
        with self._tx() as conn:
            if deduplicate:
                existing = conn.execute(
                    "SELECT id FROM tasks WHERE fingerprint = ? AND status IN ('queued','in_progress','awaiting_review','awaiting_answer','merged','failed')",
                    (fp,),
                ).fetchone()
                if existing:
                    return None
            task_id = f"task-{uuid.uuid4().hex[:8]}"
            conn.execute(
                """
                INSERT INTO tasks (
                    id, title, description, acceptance_criteria_json, contract_checks_json,
                    scope_files_json, priority, source, status, attempts, max_attempts,
                    fingerprint, last_error, merged_commit, review_ref, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '', '', '', ?, ?)
                """,
                (
                    task_id,
                    title.strip(),
                    description.strip(),
                    json.dumps(acceptance_criteria),
                    json.dumps(contract_checks or []),
                    json.dumps(scope_files or []),
                    priority,
                    source,
                    TaskStatus.QUEUED.value,
                    max_attempts,
                    fp,
                    now,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert row is not None
            return self._row_to_task(row)

    def get_task(self, task_id: str) -> Task | None:
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            return self._row_to_task(row) if row else None

    def list_tasks(self, *, status: TaskStatus | None = None, limit: int = 100) -> list[Task]:
        with self._tx() as conn:
            if status is not None:
                rows = conn.execute(
                    "SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at ASC LIMIT ?",
                    (status.value, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [self._row_to_task(r) for r in rows]

    def count_queued_tasks(self) -> int:
        with self._tx() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS c FROM tasks WHERE status = 'queued'"
            ).fetchone()
            return int(row["c"]) if row else 0

    def claim_next_task(
        self, *, min_priority: int = 0, exclude_scope_files: set[str] | None = None
    ) -> Task | None:
        with self._tx() as conn:
            rows = conn.execute(
                """
                SELECT * FROM tasks
                WHERE status = 'queued' AND priority >= ?
                ORDER BY priority DESC, created_at ASC
                LIMIT 25
                """,
                (min_priority,),
            ).fetchall()
            if not rows:
                return None
            chosen = None
            blocked = exclude_scope_files or set()
            for r in rows:
                if blocked:
                    scopes = set(json.loads(r["scope_files_json"] or "[]"))
                    if scopes and (scopes & blocked):
                        continue
                chosen = r
                break
            if chosen is None:
                return None
            now = utc_now_iso()
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, attempts = attempts + 1, updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.IN_PROGRESS.value, now, chosen["id"]),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (chosen["id"],)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def mark_task_merged(self, task_id: str, commit_sha: str) -> None:
        with self._tx() as conn:
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, merged_commit = ?, last_error = '', updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.MERGED.value, commit_sha, utc_now_iso(), task_id),
            )

    def mark_task_awaiting_review(self, task_id: str, review_ref: str) -> None:
        with self._tx() as conn:
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, review_ref = ?, last_error = '', updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.AWAITING_REVIEW.value, review_ref, utc_now_iso(), task_id),
            )

    def mark_task_awaiting_answer(self, task_id: str, question: str) -> None:
        """Pause a task waiting for a human product/architecture answer (refunds the attempt)."""
        clean_q = question.strip()[:2000]
        with self._tx() as conn:
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, attempts = MAX(0, attempts - 1), last_error = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    TaskStatus.AWAITING_ANSWER.value,
                    f"QUESTION FOR OWNER: {clean_q}",
                    utc_now_iso(),
                    task_id,
                ),
            )

    def answer_task_question(self, task_id: str, answer: str) -> Task | None:
        """Record the owner's answer on an awaiting_answer task and re-queue it cleanly."""
        now = utc_now_iso()
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row:
                return None
            prev = str(row["last_error"] or "").strip()
            ans = answer.strip()
            combined = f"{prev}\nOWNER ANSWER: {ans}" if prev else f"OWNER ANSWER: {ans}"
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, attempts = 0, last_error = ?, updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.QUEUED.value, combined[:4000], now, task_id),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def requeue_task_with_feedback(self, task_id: str, feedback: str = "") -> Task | None:
        """Send a failed or awaiting_review task back to the Implementer with optional human feedback.

        Resets attempts to 0 and records the current token_ledger watermark so the task gets
        a fresh per-task token budget on human retry (while global quota still counts all spend).
        """
        now = utc_now_iso()
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row:
                return None
            note = feedback.strip()
            last_err = f"HUMAN REVIEW FEEDBACK: {note}" if note else str(row["last_error"])
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, attempts = 0, last_error = ?, review_ref = '', updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.QUEUED.value, last_err[:4000], now, task_id),
            )
            max_row = conn.execute("SELECT COALESCE(MAX(id), 0) AS mid FROM token_ledger").fetchone()
            watermark = str(int(max_row["mid"])) if max_row else "0"
            conn.execute(
                """
                INSERT INTO kv_state(key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                """,
                (f"budget_reset_id:{task_id}", watermark, now),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def dismiss_task(self, task_id: str) -> Task | None:
        """Dismiss/archive a failed (Compost) task out of the active board while preserving history."""
        now = utc_now_iso()
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row:
                return None
            conn.execute(
                "UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?",
                (TaskStatus.CANCELLED.value, now, task_id),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def delete_cancelled_task(self, task_id: str) -> bool:
        """Permanently remove a `cancelled` task (and its run rows) so it disappears from all views."""
        with self._tx() as conn:
            row = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row or str(row["status"]) != TaskStatus.CANCELLED.value:
                return False
            conn.execute("DELETE FROM runs WHERE task_id = ?", (task_id,))
            cur = conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
            return (cur.rowcount or 0) > 0

    def update_task_fields(
        self,
        task_id: str,
        *,
        title: str | None = None,
        description: str | None = None,
        acceptance_criteria: list[str] | None = None,
        scope_files: list[str] | None = None,
        priority: int | None = None,
    ) -> Task | None:
        """Safely update a pending task's details without ever changing status to merged."""
        allowed = (TaskStatus.QUEUED.value, TaskStatus.FAILED.value, TaskStatus.AWAITING_REVIEW.value)
        now = utc_now_iso()
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row or str(row["status"]) not in allowed:
                return None
            new_title = title.strip() if (title is not None and title.strip()) else str(row["title"])
            new_desc = description.strip() if (description is not None and description.strip()) else str(row["description"])
            new_crit = (
                json.dumps([str(c).strip() for c in acceptance_criteria if str(c).strip()])
                if acceptance_criteria is not None
                else str(row["acceptance_criteria_json"])
            )
            new_scope = (
                json.dumps([str(f).strip() for f in scope_files if str(f).strip()])
                if scope_files is not None
                else str(row["scope_files_json"])
            )
            new_prio = max(1, min(100, int(priority))) if priority is not None else int(row["priority"])
            conn.execute(
                """
                UPDATE tasks
                SET title = ?, description = ?, acceptance_criteria_json = ?,
                    scope_files_json = ?, priority = ?, fingerprint = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    new_title,
                    new_desc,
                    new_crit,
                    new_scope,
                    new_prio,
                    normalize_fingerprint(new_title),
                    now,
                    task_id,
                ),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def cancel_task_with_reason(self, task_id: str, reason: str) -> Task | None:
        """Drop an outdated/unnecessary pending task as `cancelled` (NEVER `merged`) with an audit reason."""
        allowed = (TaskStatus.QUEUED.value, TaskStatus.FAILED.value, TaskStatus.AWAITING_REVIEW.value)
        now = utc_now_iso()
        clean_reason = (reason or "Dropped by owner via Supervisor").strip()[:500]
        audit_note = f"Cancelled by owner via Supervisor: {clean_reason}"
        with self._tx() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row or str(row["status"]) not in allowed:
                return None
            conn.execute(
                "UPDATE tasks SET status = ?, last_error = ?, updated_at = ? WHERE id = ?",
                (TaskStatus.CANCELLED.value, audit_note, now, task_id),
            )
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            assert updated is not None
            return self._row_to_task(updated)

    def clear_failed_tasks(self) -> int:
        """Archive all failed (Compost) tasks out of the active board."""
        now = utc_now_iso()
        with self._tx() as conn:
            cur = conn.execute(
                "UPDATE tasks SET status = ?, updated_at = ? WHERE status = ?",
                (TaskStatus.CANCELLED.value, now, TaskStatus.FAILED.value),
            )
            return cur.rowcount or 0

    def requeue_without_penalty(self, task_id: str, note: str = "") -> None:
        """Return an interrupted or rate-limited task to queued and refund its burned attempt."""
        with self._tx() as conn:
            conn.execute(
                """
                UPDATE tasks
                SET status = ?,
                    attempts = MAX(0, attempts - 1),
                    last_error = CASE WHEN ? != '' THEN ? ELSE last_error END,
                    updated_at = ?
                WHERE id = ?
                """,
                (TaskStatus.QUEUED.value, note[:4000], note[:4000], utc_now_iso(), task_id),
            )

    def mark_task_retry_or_fail(self, task_id: str, error: str) -> TaskStatus:
        with self._tx() as conn:
            row = conn.execute(
                "SELECT attempts, max_attempts FROM tasks WHERE id = ?", (task_id,)
            ).fetchone()
            if not row:
                return TaskStatus.FAILED
            attempts = int(row["attempts"])
            max_attempts = int(row["max_attempts"])
            new_status = (
                TaskStatus.QUEUED if attempts < max_attempts else TaskStatus.FAILED
            )
            conn.execute(
                """
                UPDATE tasks
                SET status = ?, last_error = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_status.value, error[:4000], utc_now_iso(), task_id),
            )
            return new_status

    # --- Runs ---

    def create_run(self, *, task_id: str, attempt: int, branch: str, worktree_path: str) -> str:
        run_id = f"run-{uuid.uuid4().hex[:8]}"
        with self._tx() as conn:
            conn.execute(
                """
                INSERT INTO runs (
                    id, task_id, attempt, branch, worktree_path, status, started_at
                ) VALUES (?, ?, ?, ?, ?, 'running', ?)
                """,
                (run_id, task_id, attempt, branch, worktree_path, utc_now_iso()),
            )
        return run_id

    def finish_run(
        self,
        run_id: str,
        *,
        status: str,
        diff_lines: int = 0,
        files_changed: list[str] | None = None,
        verification_passed: bool = False,
        verification_data: dict[str, Any] | None = None,
        judge_decision: str = "",
        judge_data: dict[str, Any] | None = None,
        merged_commit: str = "",
        error: str = "",
    ) -> None:
        with self._tx() as conn:
            conn.execute(
                """
                UPDATE runs
                SET status = ?,
                    diff_lines = ?,
                    files_changed_json = ?,
                    verification_passed = ?,
                    verification_json = ?,
                    judge_decision = ?,
                    judge_json = ?,
                    merged_commit = ?,
                    error = ?,
                    finished_at = ?
                WHERE id = ?
                """,
                (
                    status,
                    diff_lines,
                    json.dumps(files_changed or []),
                    1 if verification_passed else 0,
                    json.dumps(verification_data or {}),
                    judge_decision,
                    json.dumps(judge_data or {}),
                    merged_commit,
                    error[:4000],
                    utc_now_iso(),
                    run_id,
                ),
            )

    def list_runs_for_task(self, task_id: str) -> list[dict[str, Any]]:
        with self._tx() as conn:
            rows = conn.execute(
                "SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC",
                (task_id,),
            ).fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                out.append(
                    {
                        "id": str(r["id"]),
                        "task_id": str(r["task_id"]),
                        "attempt": int(r["attempt"]),
                        "branch": str(r["branch"]),
                        "status": str(r["status"]),
                        "diff_lines": int(r["diff_lines"]),
                        "files_changed": json.loads(r["files_changed_json"]),
                        "verification_passed": bool(r["verification_passed"]),
                        "verification": json.loads(r["verification_json"]),
                        "judge_decision": str(r["judge_decision"]),
                        "judge": json.loads(r["judge_json"]),
                        "merged_commit": str(r["merged_commit"]),
                        "error": str(r["error"]),
                        "started_at": str(r["started_at"]),
                        "finished_at": str(r["finished_at"]),
                    }
                )
            return out

    # --- Token ledger ---

    def record_usage(
        self,
        *,
        task_id: str,
        role: str,
        harness: str,
        model: str,
        input_tokens: int,
        output_tokens: int,
        cached_tokens: int,
        cost_usd: float,
        estimated: bool,
        duration_seconds: float,
        ok: bool,
        rate_limited: bool,
    ) -> None:
        with self._tx() as conn:
            conn.execute(
                """
                INSERT INTO token_ledger (
                    task_id, role, harness, model, input_tokens, output_tokens,
                    cached_tokens, cost_usd, estimated, duration_seconds,
                    ok, rate_limited, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    task_id,
                    role,
                    harness,
                    model,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    cost_usd,
                    1 if estimated else 0,
                    duration_seconds,
                    1 if ok else 0,
                    1 if rate_limited else 0,
                    utc_now_iso(),
                ),
            )

    def query_usage_since(self, since_iso: str) -> dict[str, Any]:
        with self._tx() as conn:
            row = conn.execute(
                """
                SELECT
                    COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                    COALESCE(SUM(input_tokens), 0) AS input_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(cost_usd), 0.0) AS cost_usd,
                    COUNT(*) AS requests
                FROM token_ledger
                WHERE created_at >= ?
                """,
                (since_iso,),
            ).fetchone()
            assert row is not None
            return {
                "total_tokens": int(row["total_tokens"]),
                "input_tokens": int(row["input_tokens"]),
                "output_tokens": int(row["output_tokens"]),
                "cost_usd": float(row["cost_usd"]),
                "requests": int(row["requests"]),
            }

    def query_task_tokens(self, task_id: str) -> int:
        with self._tx() as conn:
            wm_row = conn.execute(
                "SELECT value FROM kv_state WHERE key = ?",
                (f"budget_reset_id:{task_id}",),
            ).fetchone()
            min_id = int(wm_row["value"]) if (wm_row and str(wm_row["value"]).isdigit()) else 0
            row = conn.execute(
                """
                SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t
                FROM token_ledger
                WHERE task_id = ? AND id > ?
                """,
                (task_id, min_id),
            ).fetchone()
            return int(row["t"]) if row else 0

    def query_usage_by_role(self, since_iso: str) -> list[dict[str, Any]]:
        with self._tx() as conn:
            rows = conn.execute(
                """
                SELECT role, harness,
                       COUNT(*) AS requests,
                       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                       COALESCE(SUM(cost_usd), 0.0) AS cost_usd
                FROM token_ledger
                WHERE created_at >= ?
                GROUP BY role, harness
                ORDER BY total_tokens DESC
                """,
                (since_iso,),
            ).fetchall()
            return [
                {
                    "role": str(r["role"]),
                    "harness": str(r["harness"]),
                    "requests": int(r["requests"]),
                    "total_tokens": int(r["total_tokens"]),
                    "cost_usd": round(float(r["cost_usd"]), 6),
                }
                for r in rows
            ]

    def query_agent_token_breakdown(
        self,
        *,
        window_hours: float = 5.0,
        timeline_hours: int = 12,
    ) -> dict[str, Any]:
        """Accurate per-agent token consumption over rolling window, 24h, all-time, and hourly."""
        from datetime import timedelta

        now = datetime.now(timezone.utc)
        win_iso = (now - timedelta(hours=max(0.5, window_hours))).isoformat()
        day_iso = (now - timedelta(hours=24)).isoformat()
        tl_hours = max(4, min(24, int(timeline_hours)))
        tl_start = (now - timedelta(hours=tl_hours - 1)).replace(minute=0, second=0, microsecond=0)
        tl_iso = tl_start.isoformat()

        canonical_roles = ("scout", "implementer", "judge", "supervisor")
        role_map: dict[str, dict[str, Any]] = {
            r: {
                "role": r,
                "window_tokens": 0,
                "window_input": 0,
                "window_output": 0,
                "window_cached": 0,
                "window_calls": 0,
                "window_failed": 0,
                "window_estimated": 0,
                "day_tokens": 0,
                "day_cached": 0,
                "day_calls": 0,
                "day_failed": 0,
                "day_estimated": 0,
                "all_tokens": 0,
                "all_cached": 0,
                "all_calls": 0,
                "all_failed": 0,
                "avg_duration_seconds": 0.0,
                "cost_usd_24h": 0.0,
            }
            for r in canonical_roles
        }

        def _ensure(role_name: str) -> dict[str, Any]:
            if role_name not in role_map:
                role_map[role_name] = {
                    "role": role_name,
                    "window_tokens": 0,
                    "window_input": 0,
                    "window_output": 0,
                    "window_cached": 0,
                    "window_calls": 0,
                    "window_failed": 0,
                    "window_estimated": 0,
                    "day_tokens": 0,
                    "day_cached": 0,
                    "day_calls": 0,
                    "day_failed": 0,
                    "day_estimated": 0,
                    "all_tokens": 0,
                    "all_cached": 0,
                    "all_calls": 0,
                    "all_failed": 0,
                    "avg_duration_seconds": 0.0,
                    "cost_usd_24h": 0.0,
                }
            return role_map[role_name]

        hourly_buckets: dict[str, dict[str, Any]] = {}
        ordered_keys: list[str] = []
        for i in range(tl_hours):
            dt = tl_start + timedelta(hours=i)
            key = dt.strftime("%Y-%m-%dT%H")
            ordered_keys.append(key)
            hourly_buckets[key] = {
                "hour": key,
                "label": dt.strftime("%H:00"),
                "scout": 0,
                "implementer": 0,
                "judge": 0,
                "supervisor": 0,
                "other": 0,
                "total": 0,
                "cached": 0,
                "calls": 0,
                "failed_calls": 0,
            }

        with self._tx() as conn:
            # All-time per role
            for row in conn.execute(
                """
                SELECT role,
                       COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                       COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                       COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed_calls,
                       COALESCE(AVG(duration_seconds), 0.0) AS avg_sec
                FROM token_ledger
                GROUP BY role
                """
            ).fetchall():
                d = _ensure(str(row["role"]))
                d["all_calls"] = int(row["calls"])
                d["all_tokens"] = int(row["total_tokens"])
                d["all_cached"] = int(row["cached_tokens"])
                d["all_failed"] = int(row["failed_calls"])
                d["avg_duration_seconds"] = round(float(row["avg_sec"] or 0.0), 1)

            # 24h per role
            for row in conn.execute(
                """
                SELECT role,
                       COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                       COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                       COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed_calls,
                       COALESCE(SUM(CASE WHEN estimated = 1 THEN 1 ELSE 0 END), 0) AS est_calls,
                       COALESCE(SUM(cost_usd), 0.0) AS cost_usd
                FROM token_ledger
                WHERE created_at >= ?
                GROUP BY role
                """,
                (day_iso,),
            ).fetchall():
                d = _ensure(str(row["role"]))
                d["day_calls"] = int(row["calls"])
                d["day_tokens"] = int(row["total_tokens"])
                d["day_cached"] = int(row["cached_tokens"])
                d["day_failed"] = int(row["failed_calls"])
                d["day_estimated"] = int(row["est_calls"])
                d["cost_usd_24h"] = round(float(row["cost_usd"] or 0.0), 4)

            # Rolling window per role
            for row in conn.execute(
                """
                SELECT role,
                       COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens), 0) AS inp,
                       COALESCE(SUM(output_tokens), 0) AS outp,
                       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                       COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                       COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed_calls,
                       COALESCE(SUM(CASE WHEN estimated = 1 THEN 1 ELSE 0 END), 0) AS est_calls
                FROM token_ledger
                WHERE created_at >= ?
                GROUP BY role
                """,
                (win_iso,),
            ).fetchall():
                d = _ensure(str(row["role"]))
                d["window_calls"] = int(row["calls"])
                d["window_input"] = int(row["inp"])
                d["window_output"] = int(row["outp"])
                d["window_tokens"] = int(row["total_tokens"])
                d["window_cached"] = int(row["cached_tokens"])
                d["window_failed"] = int(row["failed_calls"])
                d["window_estimated"] = int(row["est_calls"])

            # Hourly breakdown over last N hours
            for row in conn.execute(
                """
                SELECT SUBSTR(created_at, 1, 13) AS hr,
                       role,
                       COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
                       COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                       COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed_calls
                FROM token_ledger
                WHERE created_at >= ?
                GROUP BY hr, role
                """,
                (tl_iso,),
            ).fetchall():
                hr = str(row["hr"])
                b = hourly_buckets.get(hr)
                if not b:
                    continue
                rname = str(row["role"])
                tok = int(row["total_tokens"])
                if rname in ("scout", "implementer", "judge", "supervisor"):
                    b[rname] += tok
                else:
                    b["other"] += tok
                b["total"] += tok
                b["cached"] += int(row["cached_tokens"])
                b["calls"] += int(row["calls"])
                b["failed_calls"] += int(row["failed_calls"])

        by_role = list(role_map.values())
        totals = {
            "window_tokens": sum(d["window_tokens"] for d in by_role),
            "window_cached": sum(d["window_cached"] for d in by_role),
            "window_calls": sum(d["window_calls"] for d in by_role),
            "window_failed": sum(d["window_failed"] for d in by_role),
            "day_tokens": sum(d["day_tokens"] for d in by_role),
            "day_cached": sum(d["day_cached"] for d in by_role),
            "day_calls": sum(d["day_calls"] for d in by_role),
            "day_failed": sum(d["day_failed"] for d in by_role),
            "all_tokens": sum(d["all_tokens"] for d in by_role),
            "all_cached": sum(d["all_cached"] for d in by_role),
            "all_calls": sum(d["all_calls"] for d in by_role),
            "all_failed": sum(d["all_failed"] for d in by_role),
        }
        return {
            "window_hours": window_hours,
            "by_role": by_role,
            "totals": totals,
            "hourly": [hourly_buckets[k] for k in ordered_keys],
        }

    def recent_ledger(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._tx() as conn:
            rows = conn.execute(
                "SELECT * FROM token_ledger ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
            return [dict(r) for r in rows]

    # --- Events ---

    def log_event(
        self, kind: str, message: str, *, level: str = "info", meta: dict[str, Any] | None = None
    ) -> None:
        with self._tx() as conn:
            conn.execute(
                "INSERT INTO events(level, kind, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?)",
                (level, kind, message, json.dumps(meta or {}), utc_now_iso()),
            )

    def recent_events(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._tx() as conn:
            rows = conn.execute(
                "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "level": str(r["level"]),
                    "kind": str(r["kind"]),
                    "message": str(r["message"]),
                    "meta": json.loads(r["meta_json"]),
                    "created_at": str(r["created_at"]),
                }
                for r in rows
            ]
