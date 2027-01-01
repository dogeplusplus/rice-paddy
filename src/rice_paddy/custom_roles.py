"""Declarative Markdown roles (.rice-paddy/roles/*.md) and workflows (.rice-paddy/workflows/*.md).

Inspired by OpenFactory's plain-file factory standard: drop a Markdown file with
lightweight YAML frontmatter into `.rice-paddy/roles/` (e.g. `security-reviewer.md`)
to layer domain-specific guidance onto Implementer, Blind Judge, or Scout — optionally
scoped to specific file globs (`paths:`) so unrelated tasks pay zero extra tokens.
"""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass, field
from pathlib import Path

from .config import paddy_dir


@dataclass(slots=True)
class CustomRole:
    slug: str
    name: str
    stage: str = "judge"  # "implementer" | "judge" | "scout" | "all"
    paths: list[str] = field(default_factory=list)
    body: str = ""
    source_path: str = ""


@dataclass(slots=True)
class CustomWorkflow:
    slug: str
    name: str
    match_keywords: list[str] = field(default_factory=list)
    body: str = ""
    source_path: str = ""


def _parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse lightweight `---` YAML-style frontmatter without external dependencies."""
    stripped = text.lstrip()
    if not stripped.startswith("---"):
        return {}, text.strip()
    lines = stripped.splitlines()
    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        return {}, text.strip()

    meta: dict[str, str] = {}
    for line in lines[1:end_idx]:
        if ":" not in line or line.strip().startswith("#"):
            continue
        k, v = line.split(":", 1)
        meta[k.strip().lower()] = v.strip().strip('"').strip("'")
    body = "\n".join(lines[end_idx + 1 :]).strip()
    return meta, body


def _split_csv(raw: str) -> list[str]:
    if not raw:
        return []
    cleaned = raw.strip().strip("[]")
    return [p.strip().strip('"').strip("'") for p in cleaned.split(",") if p.strip()]


def load_custom_roles(repo_path: Path) -> list[CustomRole]:
    """Load declarative `.rice-paddy/roles/*.md` (or legacy `.factory/roles/*.md`)."""
    roles_dir = paddy_dir(repo_path) / "roles"
    if not roles_dir.is_dir():
        return []
    roles: list[CustomRole] = []
    for md_file in sorted(roles_dir.glob("*.md")):
        try:
            raw = md_file.read_text(encoding="utf-8")
        except OSError:
            continue
        meta, body = _parse_frontmatter(raw)
        if not body:
            continue
        stage = meta.get("stage", "").lower()
        if not stage:
            # Support OpenFactory-style `reviews: yes` / `edits: yes` frontmatter too
            if meta.get("reviews", "").lower() in ("yes", "true"):
                stage = "judge"
            elif meta.get("edits", "").lower() in ("yes", "true"):
                stage = "implementer"
            else:
                stage = "judge"
        if stage not in ("implementer", "judge", "scout", "all"):
            stage = "judge"
        roles.append(
            CustomRole(
                slug=md_file.stem,
                name=meta.get("name") or md_file.stem.replace("-", " ").title(),
                stage=stage,
                paths=_split_csv(meta.get("paths", "")),
                body=body[:2400],
                source_path=str(md_file.relative_to(repo_path)).replace("\\", "/"),
            )
        )
    return roles


def load_custom_workflows(repo_path: Path) -> list[CustomWorkflow]:
    """Load declarative `.rice-paddy/workflows/*.md` files."""
    wf_dir = paddy_dir(repo_path) / "workflows"
    if not wf_dir.is_dir():
        return []
    workflows: list[CustomWorkflow] = []
    for md_file in sorted(wf_dir.glob("*.md")):
        try:
            raw = md_file.read_text(encoding="utf-8")
        except OSError:
            continue
        meta, body = _parse_frontmatter(raw)
        if not body:
            continue
        kws = _split_csv(meta.get("keywords", "") or meta.get("match", ""))
        if not kws:
            kws = [md_file.stem.replace("-", " ").lower()]
        workflows.append(
            CustomWorkflow(
                slug=md_file.stem,
                name=meta.get("name") or md_file.stem.replace("-", " ").title(),
                match_keywords=[k.lower() for k in kws],
                body=body[:2400],
                source_path=str(md_file.relative_to(repo_path)).replace("\\", "/"),
            )
        )
    return workflows


def _paths_match(globs: list[str], files: list[str]) -> bool:
    if not globs:
        return True
    if not files:
        return False
    for f in files:
        norm = f.replace("\\", "/")
        for pat in globs:
            if fnmatch.fnmatch(norm, pat) or fnmatch.fnmatch(Path(norm).name, pat):
                return True
    return False


def render_matching_roles_block(
    repo_path: Path,
    *,
    stage: str,
    files: list[str] | None = None,
) -> str:
    """Return a concise prompt block for all custom roles matching `stage` and `files`."""
    roles = load_custom_roles(repo_path)
    matched = [
        r
        for r in roles
        if r.stage in (stage, "all") and _paths_match(r.paths, files or [])
    ]
    if not matched:
        return ""
    blocks = [f"### Custom Role: {r.name} (`{r.source_path}`)\n{r.body}" for r in matched]
    return "\n=== CUSTOM REPOSITORY ROLES ===\n" + "\n\n".join(blocks) + "\n"


def render_matching_workflow_block(
    repo_path: Path,
    *,
    task_title: str,
    task_description: str = "",
) -> str:
    """Return a concise prompt block if a `.rice-paddy/workflows/*.md` matches the task."""
    workflows = load_custom_workflows(repo_path)
    if not workflows:
        return ""
    haystack = f"{task_title}\n{task_description}".lower()
    matched = [
        w for w in workflows if any(kw in haystack for kw in w.match_keywords)
    ]
    if not matched:
        return ""
    top = matched[0]
    return (
        f"\n=== MATCHED WORKFLOW ({top.name} — `{top.source_path}`) ===\n"
        f"{top.body}\n"
    )
