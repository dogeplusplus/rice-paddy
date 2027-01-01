"""First-class Agent Skills (`SKILL.md`) engine for Rice Paddy.

Compatible with the standard `agentskills.io` `SKILL.md` format (Antigravity,
Claude Code, Cursor, Codex, `pstack`), with token-efficient progressive
disclosure:
  - `always`: compact invariant skills pinned into the byte-identical static
    prompt prefix for maximum KV prompt-cache hits.
  - `auto`: path- or keyword-triggered skills injected only when a task matches,
    paying zero extra tokens on unrelated tasks.
  - `on_demand`: listed as a 1-line catalog for Implementer to read on demand.
  - `check`: optional deterministic shell command executed by Inspect-Bot
    (zero LLM tokens) when matching files change.
"""

from __future__ import annotations

import fnmatch
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import DEFAULT_ROLE_SKILLS_MAP, FactoryConfig, SkillsConfig, paddy_dir

BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent / "builtin_skills"
USER_SKILLS_DIR = Path.home() / ".rice-paddy" / "skills"

VALID_ROLES = ("supervisor", "scout", "implementer", "judge", "verifier")
VALID_LOAD_MODES = ("always", "auto", "on_demand")

DEFAULT_ROLE_SKILLS: dict[str, list[str]] = DEFAULT_ROLE_SKILLS_MAP


@dataclass(slots=True)
class Skill:
    slug: str
    name: str
    description: str
    body: str
    source_path: str
    origin: str = "builtin"  # "repo" | "user" | "extra" | "builtin"
    roles: list[str] = field(default_factory=lambda: ["all"])
    load: str = "on_demand"  # "always" | "auto" | "on_demand"
    paths: list[str] = field(default_factory=list)
    keywords: list[str] = field(default_factory=list)
    check: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "slug": self.slug,
            "name": self.name,
            "description": self.description,
            "origin": self.origin,
            "source_path": self.source_path,
            "roles": list(self.roles),
            "load": self.load,
            "paths": list(self.paths),
            "keywords": list(self.keywords),
            "check": self.check,
        }


def _parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse lightweight `---` YAML-style frontmatter without external deps."""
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
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        meta[k.strip().lower()] = val
    body = "\n".join(lines[end_idx + 1 :]).strip()
    return meta, body


def _split_list(raw: str) -> list[str]:
    if not raw:
        return []
    cleaned = raw.strip().strip("[]")
    return [p.strip().strip('"').strip("'") for p in cleaned.split(",") if p.strip()]


def _load_skill_file(skill_md: Path, *, origin: str) -> Skill | None:
    try:
        raw = skill_md.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    meta, body = _parse_frontmatter(raw)
    if not body:
        return None
    slug = skill_md.parent.name.strip().lower().replace("_", "-")
    name = meta.get("name") or slug
    description = meta.get("description") or (body.splitlines()[0].lstrip("# ").strip()[:160])
    roles = [r.lower() for r in _split_list(meta.get("roles", ""))] or ["all"]
    load = meta.get("load", "").lower().strip()
    paths = _split_list(meta.get("paths", ""))
    keywords = [k.lower() for k in _split_list(meta.get("keywords", ""))]
    if load not in VALID_LOAD_MODES:
        load = "auto" if (paths or keywords) else "on_demand"
    check = meta.get("check", "").strip()
    return Skill(
        slug=slug,
        name=name,
        description=description,
        body=body,
        source_path=str(skill_md.resolve()),
        origin=origin,
        roles=roles,
        load=load,
        paths=paths,
        keywords=keywords,
        check=check,
    )


def _scan_skills_dir(base_dir: Path, *, origin: str) -> list[Skill]:
    if not base_dir.is_dir():
        return []
    found: list[Skill] = []
    for child in sorted(base_dir.iterdir()):
        if not child.is_dir() or child.name.startswith("."):
            continue
        skill_md = child / "SKILL.md"
        if skill_md.is_file():
            sk = _load_skill_file(skill_md, origin=origin)
            if sk is not None:
                found.append(sk)
    return found


def discover_skills(
    repo_path: Path,
    skills_cfg: SkillsConfig | None = None,
) -> dict[str, Skill]:
    """Discover all skills across built-in, extra, user-global, and repo-local tiers.

    Precedence (highest wins): repo-local > user-global > extra_dirs > built-in.
    """
    cfg = skills_cfg or SkillsConfig()
    registry: dict[str, Skill] = {}

    # 1. Built-in Rice Paddy starter skills
    for sk in _scan_skills_dir(BUILTIN_SKILLS_DIR, origin="builtin"):
        registry[sk.slug] = sk

    # 2. Extra configured skill directories (e.g. ~/.agents/skills)
    for raw_dir in cfg.extra_dirs:
        p = Path(raw_dir).expanduser()
        if not p.is_absolute():
            p = (repo_path / p).resolve()
        for sk in _scan_skills_dir(p, origin="extra"):
            registry[sk.slug] = sk

    # 3. User-global ~/.rice-paddy/skills
    for sk in _scan_skills_dir(USER_SKILLS_DIR, origin="user"):
        registry[sk.slug] = sk

    # 4. Repo-local .agents/skills and .rice-paddy/skills (highest priority)
    for repo_dir in (repo_path / ".agents" / "skills", paddy_dir(repo_path) / "skills"):
        for sk in _scan_skills_dir(repo_dir, origin="repo"):
            registry[sk.slug] = sk

    return registry


def get_role_skill_slugs(skills_cfg: SkillsConfig | None, role: str) -> list[str]:
    """Return the configured skill slugs for a given role."""
    cfg = skills_cfg or SkillsConfig()
    if not cfg.enabled:
        return []
    role_key = role.lower().strip()
    if role_key in cfg.roles:
        return list(cfg.roles[role_key])
    return list(DEFAULT_ROLE_SKILLS.get(role_key, []))


def _paths_match(globs: list[str], files: list[str]) -> bool:
    if not globs:
        return False
    if not files:
        return False
    for f in files:
        norm = f.replace("\\", "/")
        name = Path(norm).name
        for pat in globs:
            if fnmatch.fnmatch(norm, pat) or fnmatch.fnmatch(name, pat):
                return True
    return False


def _keywords_match(keywords: list[str], text: str) -> bool:
    if not keywords or not text:
        return False
    low = text.lower()
    return any(kw in low for kw in keywords)


def _trim_body(body: str, max_chars: int) -> str:
    if max_chars <= 0 or len(body) <= max_chars:
        return body
    return body[:max_chars].rstrip() + "\n... (skill truncated)"


def render_static_skills_prefix(
    repo_path: Path,
    cfg: FactoryConfig,
    *,
    role: str,
) -> tuple[str, list[str]]:
    """Render KV-cache-friendly static skills block (`always` + `on_demand` index).

    Pinned in the invariant static prefix of prompts so repeated runs hit
    prompt caches instead of re-billing skill instructions every cycle.
    """
    if not cfg.skills.enabled:
        return "", []
    registry = discover_skills(repo_path, cfg.skills)
    equipped = get_role_skill_slugs(cfg.skills, role)
    if not equipped:
        return "", []

    always_blocks: list[str] = []
    catalog_lines: list[str] = []
    active_slugs: list[str] = []

    for slug in equipped:
        sk = registry.get(slug)
        if sk is None:
            continue
        if sk.load == "always":
            body = _trim_body(sk.body, cfg.skills.max_skill_chars)
            always_blocks.append(f"### Skill: {sk.name} (`{sk.slug}`, {sk.origin})\n{body}")
            active_slugs.append(sk.slug)
        elif sk.load == "on_demand" and role == "implementer":
            catalog_lines.append(f"- `{sk.slug}` ({sk.source_path}): {sk.description}")

    parts: list[str] = []
    if always_blocks:
        parts.append("=== EQUIPPED AGENT SKILLS ===\n" + "\n\n".join(always_blocks))
    if catalog_lines:
        parts.append(
            "=== ON-DEMAND SKILLS CATALOG (read SKILL.md only if directly relevant to this task) ===\n"
            + "\n".join(catalog_lines)
        )
    if not parts:
        return "", []
    return "\n" + "\n\n".join(parts) + "\n", active_slugs


def render_dynamic_skills_block(
    repo_path: Path,
    cfg: FactoryConfig,
    *,
    role: str,
    files: list[str] | None = None,
    text: str = "",
    has_screenshots: bool = False,
) -> tuple[str, list[str]]:
    """Render path/keyword-triggered (`auto`) skills for the current task only."""
    if not cfg.skills.enabled:
        return "", []
    registry = discover_skills(repo_path, cfg.skills)
    equipped = get_role_skill_slugs(cfg.skills, role)
    if not equipped:
        return "", []

    blocks: list[str] = []
    active_slugs: list[str] = []
    file_list = files or []

    for slug in equipped:
        sk = registry.get(slug)
        if sk is None or sk.load == "always":
            continue
        # For fast read-only roles, allow triggered on_demand skills to inline too
        if sk.load == "on_demand" and role == "implementer":
            continue

        matched = False
        if has_screenshots and "screenshot" in sk.keywords:
            matched = True
        elif sk.paths and _paths_match(sk.paths, file_list):
            matched = True
        elif sk.keywords and _keywords_match(sk.keywords, text):
            matched = True
        elif not sk.paths and not sk.keywords and sk.load == "auto":
            matched = True

        if matched:
            body = _trim_body(sk.body, cfg.skills.max_skill_chars)
            blocks.append(f"### Triggered Skill: {sk.name} (`{sk.slug}`, {sk.origin})\n{body}")
            active_slugs.append(sk.slug)

    if not blocks:
        return "", []
    return "\n=== CONTEXTUAL TRIGGERED SKILLS ===\n" + "\n\n".join(blocks) + "\n", active_slugs


def collect_skill_check_commands(
    repo_path: Path,
    cfg: FactoryConfig,
    *,
    files_changed: list[str],
) -> list[str]:
    """Collect deterministic `check:` commands from equipped skills matching `files_changed`."""
    if not cfg.skills.enabled or not files_changed:
        return []
    registry = discover_skills(repo_path, cfg.skills)
    equipped_union: list[str] = []
    for role in ("verifier", "implementer", "judge"):
        for slug in get_role_skill_slugs(cfg.skills, role):
            if slug not in equipped_union:
                equipped_union.append(slug)

    cmds: list[str] = []
    for slug in equipped_union:
        sk = registry.get(slug)
        if sk is None or not sk.check:
            continue
        if not sk.paths or _paths_match(sk.paths, files_changed):
            if sk.check not in cmds:
                cmds.append(sk.check)
    return cmds


def scaffold_repo_skills(repo_path: Path) -> list[Path]:
    """Create editable repo-local `design-principles` and `project-goals` starter skills."""
    skills_root = paddy_dir(repo_path) / "skills"
    skills_root.mkdir(parents=True, exist_ok=True)
    created: list[Path] = []
    for slug in ("design-principles", "project-goals"):
        dest = skills_root / slug / "SKILL.md"
        if dest.exists():
            continue
        src = BUILTIN_SKILLS_DIR / slug / "SKILL.md"
        if src.is_file():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
            created.append(dest)
    return created


def install_skills_from_source(
    repo_path: Path,
    source: str,
    *,
    global_install: bool = False,
) -> list[str]:
    """Install one or more `SKILL.md` directories from a local path or git URL.

    Returns the list of installed skill slugs.
    """
    dest_root = USER_SKILLS_DIR if global_install else (paddy_dir(repo_path) / "skills")
    dest_root.mkdir(parents=True, exist_ok=True)

    is_url = source.startswith(("http://", "https://", "git@", "ssh://"))
    tmp_ctx = tempfile.TemporaryDirectory(prefix="rice-paddy-skill-") if is_url else None
    try:
        if is_url:
            assert tmp_ctx is not None
            clone_dir = Path(tmp_ctx.name) / "repo"
            proc = subprocess.run(
                ["git", "clone", "--depth", "1", source, str(clone_dir)],
                capture_output=True,
                text=True,
                check=False,
                timeout=60,
            )
            if proc.returncode != 0:
                raise RuntimeError(f"git clone failed: {(proc.stderr or proc.stdout).strip()}")
            src_path = clone_dir
        else:
            src_path = Path(source).expanduser().resolve()
            if not src_path.exists():
                raise FileNotFoundError(f"Skill source not found: {src_path}")

        skill_files: list[Path] = []
        if src_path.is_file() and src_path.name == "SKILL.md":
            skill_files = [src_path]
        elif (src_path / "SKILL.md").is_file():
            skill_files = [src_path / "SKILL.md"]
        else:
            skill_files = sorted(src_path.rglob("SKILL.md"))

        if not skill_files:
            raise ValueError(f"No SKILL.md files found under {source}")

        installed: list[str] = []
        for sf in skill_files:
            sk_dir = sf.parent
            slug = sk_dir.name.strip().lower().replace("_", "-")
            target = dest_root / slug
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(sk_dir, target)
            installed.append(slug)
        return installed
    finally:
        if tmp_ctx is not None:
            tmp_ctx.cleanup()
