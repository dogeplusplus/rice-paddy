"""Self-curating cross-session learnings store (.rice-paddy/learnings.md) — zero extra LLM tokens.

Two-tier memory:
1. Durable Rules (Auto-Distilled): recurring Blind Judge catches and pitfalls
   promoted automatically when seen >= 2 times so key lessons never scroll off.
2. Recent Activity: compact rolling tail of recent merges and one-off notes.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import factory_dir

MAX_DURABLE_RULES = 10
MAX_RECENT_ENTRIES = 12
MAX_PROMPT_CHARS = 2400

_VOLATILE_RE = re.compile(r"\btask-[0-9a-f]{6,12}\b|\b[0-9a-f]{7,40}\b|line\s+\d+|L\d+", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


def _normalize_issue_key(text: str) -> str:
    cleaned = _VOLATILE_RE.sub("", text.lower())
    cleaned = re.sub(r"\[reviewer\s*\d+\]", "", cleaned)
    cleaned = re.sub(r"[^a-z0-9\s/_.-]+", " ", cleaned)
    cleaned = _SPACE_RE.sub(" ", cleaned).strip()
    return cleaned[:96]


class LearningsStore:
    """Bounded, self-distilling repo memory so Scout & Implementer compound efficiency over time."""

    def __init__(self, repo_path: Path) -> None:
        self.path = factory_dir(repo_path) / "learnings.md"

    def read_for_prompt(self, max_chars: int = MAX_PROMPT_CHARS) -> str:
        if not self.path.exists():
            return ""
        text = self.path.read_text(encoding="utf-8", errors="ignore").strip()
        if not text:
            return ""
        if len(text) <= max_chars:
            return text
        # Preserve Durable Rules at the top and trim only the oldest recent activity if needed
        return text[:max_chars] + "\n... (older learnings truncated)"

    def _parse_existing(self) -> tuple[list[str], list[str]]:
        if not self.path.exists():
            return [], []
        durable: list[str] = []
        recent: list[str] = []
        section = "recent"
        for ln in self.path.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = ln.strip()
            if s.startswith("## Durable Rules"):
                section = "durable"
                continue
            if s.startswith("## Recent Activity"):
                section = "recent"
                continue
            if s.startswith("- "):
                if section == "durable":
                    durable.append(s)
                else:
                    recent.append(s)
        return durable, recent

    def _write(self, durable: list[str], recent: list[str]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        parts = ["# Rice Paddy Repo Learnings (auto-curated)\n"]
        if durable:
            parts.append("## Durable Rules (Auto-Distilled from Recurring Catches)")
            parts.extend(durable[:MAX_DURABLE_RULES])
            parts.append("")
        if recent:
            parts.append("## Recent Activity")
            parts.extend(recent[-MAX_RECENT_ENTRIES:])
            parts.append("")
        self.path.write_text("\n".join(parts).rstrip() + "\n", encoding="utf-8")

    def record(self, kind: str, summary: str) -> None:
        durable, recent = self._parse_existing()
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        clean = " ".join(summary.strip().split())[:240]
        if not clean:
            return
        if kind == "rule":
            entry = f"- (rule) {clean}"
            if entry not in durable:
                durable.append(entry)
        else:
            entry = f"- [{ts}] ({kind}) {clean}"
            if entry not in recent:
                recent.append(entry)
        self._write(durable, recent)

    def record_judge_catch(self, issues: list[str], *, task_title: str = "") -> None:
        """Record Blind Judge revision/rejection issues for future distillation."""
        for iss in issues[:3]:
            clean = re.sub(r"^\[Reviewer\s*\d+\]\s*", "", str(iss).strip())
            clean = " ".join(clean.split())[:220]
            if len(clean) < 12:
                continue
            prefix = f"{task_title[:48]}: " if task_title else ""
            self.record("judge_catch", f"{prefix}{clean}")

    def distill_from_db(self, db: Any, *, min_occurrences: int = 2) -> int:
        """Promote recurring Blind Judge catches from SQLite `runs` into Durable Rules (zero-LLM)."""
        counts: Counter[str] = Counter()
        representative: dict[str, str] = {}

        with db._tx() as conn:
            rows = conn.execute(
                """
                SELECT judge_json FROM runs
                WHERE judge_decision IN ('REVISE', 'REJECT')
                  AND judge_json IS NOT NULL AND judge_json != '{}'
                ORDER BY started_at DESC LIMIT 120
                """
            ).fetchall()

        for row in rows:
            try:
                jd = json.loads(str(row["judge_json"]))
            except (json.JSONDecodeError, TypeError):
                continue
            for iss in jd.get("issues") or []:
                clean = re.sub(r"^\[Reviewer\s*\d+\]\s*", "", str(iss).strip())
                clean = " ".join(clean.split())[:220]
                if len(clean) < 12:
                    continue
                key = _normalize_issue_key(clean)
                if not key:
                    continue
                counts[key] += 1
                representative.setdefault(key, clean)

        durable, recent = self._parse_existing()
        # Preserve manually-added `(rule)` entries while rebuilding auto-distilled `(xN)` rules
        manual_rules = [d for d in durable if d.startswith("- (rule) ")]
        auto_rules: list[str] = []
        for key, cnt in counts.most_common(MAX_DURABLE_RULES):
            if cnt < min_occurrences:
                break
            auto_rules.append(f"- [x{cnt}] {representative[key]}")

        combined_durable = (manual_rules + auto_rules)[:MAX_DURABLE_RULES]
        if combined_durable or recent:
            self._write(combined_durable, recent)
        return len(auto_rules)
