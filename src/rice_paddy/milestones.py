"""Product Milestone Gate & DESIGN.md contract loader.

Prevents Scout from drifting into micro-busywork (data-* attributes, endless file
splitting) while core P0 user-facing journeys remain incomplete.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .config import factory_dir


@dataclass(slots=True)
class Milestone:
    id: str
    title: str
    priority: str = "P0"  # P0 (blocking core journey), P1, P2
    status: str = "open"  # open | done
    acceptance_criteria: list[str] = field(default_factory=list)
    scenario_ref: str = ""


class MilestoneStore:
    """Persistent JSON milestone checklist stored at `.factory/milestones.json`."""

    def __init__(self, repo_path: Path) -> None:
        self.repo_path = repo_path.resolve()
        self.path = factory_dir(self.repo_path) / "milestones.json"

    def list_milestones(self) -> list[Milestone]:
        if not self.path.exists():
            return []
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        if not isinstance(raw, list):
            return []
        out: list[Milestone] = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("title"):
                continue
            out.append(
                Milestone(
                    id=str(item.get("id") or f"ms-{uuid.uuid4().hex[:6]}"),
                    title=str(item["title"]),
                    priority=str(item.get("priority") or "P0").upper(),
                    status=str(item.get("status") or "open").lower(),
                    acceptance_criteria=[str(c) for c in item.get("acceptance_criteria", []) if str(c).strip()],
                    scenario_ref=str(item.get("scenario_ref") or ""),
                )
            )
        return out

    def _save(self, items: list[Milestone]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps([asdict(m) for m in items], indent=2) + "\n",
            encoding="utf-8",
        )

    def add(
        self,
        *,
        title: str,
        priority: str = "P0",
        acceptance_criteria: list[str] | None = None,
        scenario_ref: str = "",
    ) -> Milestone:
        items = self.list_milestones()
        m = Milestone(
            id=f"ms-{uuid.uuid4().hex[:6]}",
            title=title.strip(),
            priority=priority.strip().upper() or "P0",
            status="open",
            acceptance_criteria=[c.strip() for c in (acceptance_criteria or []) if c.strip()],
            scenario_ref=scenario_ref.strip(),
        )
        items.append(m)
        self._save(items)
        return m

    def mark_done(self, milestone_id: str) -> Milestone | None:
        items = self.list_milestones()
        target: Milestone | None = None
        for m in items:
            if m.id == milestone_id:
                m.status = "done"
                target = m
                break
        if target is not None:
            self._save(items)
        return target

    def open_p0(self) -> list[Milestone]:
        return [m for m in self.list_milestones() if m.status != "done" and m.priority == "P0"]

    def format_for_prompt(self) -> str:
        items = self.list_milestones()
        open_items = [m for m in items if m.status != "done"]
        if not open_items:
            return ""
        p0_open = [m for m in open_items if m.priority == "P0"]
        lines = ["\n🎯 PRODUCT MILESTONES (User-Facing Vertical-Slice Gates):"]
        for m in open_items[:8]:
            crit = f" | Criteria: {'; '.join(m.acceptance_criteria[:3])}" if m.acceptance_criteria else ""
            scen = f" | Holdout scenario: {m.scenario_ref}" if m.scenario_ref else ""
            lines.append(f"- [{m.priority}] ({m.id}) {m.title}{crit}{scen}")
        if p0_open:
            lines.append(
                "\n⛔ HARD P0 GATE RULE: One or more P0 user-facing milestones are STILL OPEN. "
                "You are STRICTLY FORBIDDEN from proposing internal refactors, file-splitting extractions, "
                "data-* attributes, or cosmetic micro-tweaks. Every proposed task MUST directly ship or "
                "unblock an open P0 milestone end-to-end!"
            )
        return "\n".join(lines) + "\n"


def read_design_doc(repo_path: Path, max_chars: int = 3500) -> str:
    """Read DESIGN.md (or docs/DESIGN.md) to align Implementer and Visual Blind Judge on taste."""
    for candidate in (repo_path / "DESIGN.md", repo_path / "docs" / "DESIGN.md"):
        if candidate.exists():
            try:
                text = candidate.read_text(encoding="utf-8", errors="ignore").strip()
            except OSError:
                continue
            if len(text) > max_chars:
                return text[:max_chars] + "\n... (DESIGN.md truncated)"
            return text
    return ""


def read_contracts_doc(repo_path: Path, *, fallback_repo_path: Path | None = None, max_chars: int = 3500) -> str:
    """Read shared integration contracts (.factory/contracts.md or CONTRACTS.md).

    Keeps parallel workers aligned on ports, proxy paths, API routes, and storage keys.
    """
    roots = [repo_path]
    if fallback_repo_path is not None and fallback_repo_path.resolve() != repo_path.resolve():
        roots.append(fallback_repo_path)
    for root in roots:
        for candidate in (
            factory_dir(root) / "contracts.md",
            root / "CONTRACTS.md",
            root / "docs" / "CONTRACTS.md",
        ):
            if candidate.exists():
                try:
                    text = candidate.read_text(encoding="utf-8", errors="ignore").strip()
                except OSError:
                    continue
                if text:
                    if len(text) > max_chars:
                        return text[:max_chars] + "\n... (contracts.md truncated)"
                    return text
    return ""
