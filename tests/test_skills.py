"""Tests for Rice Paddy's Agent Skills (`SKILL.md`) engine, config, and CLI."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from rice_paddy.cli import main as cli_main
from rice_paddy.config import (
    DEFAULT_ROLE_SKILLS_MAP,
    FactoryConfig,
    init_repo_config,
    load_config,
    render_config_toml,
)
from rice_paddy.skills import (
    DEFAULT_ROLE_SKILLS,
    collect_skill_check_commands,
    discover_skills,
    get_role_skill_slugs,
    install_skills_from_source,
    render_dynamic_skills_block,
    render_static_skills_prefix,
    scaffold_repo_skills,
)


def _init_git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "demo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "README.md").write_text("# Demo\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, check=True)
    return repo


def test_builtin_discovery_and_repo_override(tmp_path: Path) -> None:
    repo = _init_git_repo(tmp_path)
    cfg = FactoryConfig()
    cfg.skills.extra_dirs = []

    reg = discover_skills(repo, cfg.skills)
    for expected in (
        "design-principles",
        "project-goals",
        "empirical-research",
        "anti-slop-gate",
        "vertical-slice-slicing",
        "tdd-behavior-first",
        "ui-craft",
        "security-hygiene",
        "unslop-review",
        "security-audit",
        "visual-qa-critique",
        "root-cause-discipline",
        "prove-it-works",
        "laziness-and-focus",
        "blast-radius-check",
        "model-the-domain",
        "encode-lessons-structurally",
    ):
        assert expected in reg
        assert reg[expected].origin == "builtin"

    # Repo-local override takes highest precedence over built-in
    override = repo / ".rice-paddy" / "skills" / "design-principles" / "SKILL.md"
    override.parent.mkdir(parents=True, exist_ok=True)
    override.write_text(
        "---\nname: design-principles\ndescription: Custom repo principles\nload: always\n---\nAlways use integer cents.\n",
        encoding="utf-8",
    )
    reg2 = discover_skills(repo, cfg.skills)
    assert reg2["design-principles"].origin == "repo"
    assert "integer cents" in reg2["design-principles"].body


def test_static_prefix_and_auto_trigger_token_efficiency(tmp_path: Path) -> None:
    repo = _init_git_repo(tmp_path)
    cfg = FactoryConfig()
    cfg.skills.extra_dirs = []

    # Static prefix includes `always` skills only
    static_block, static_slugs = render_static_skills_prefix(repo, cfg, role="implementer")
    assert "design-principles" in static_slugs
    assert "laziness-and-focus" in static_slugs
    assert "root-cause-discipline" in static_slugs
    assert "prove-it-works" in static_slugs
    assert "tdd-behavior-first" in static_slugs
    for auto_slug in (
        "ui-craft",
        "security-hygiene",
        "blast-radius-check",
        "model-the-domain",
        "encode-lessons-structurally",
    ):
        assert auto_slug not in static_slugs
    assert "EQUIPPED AGENT SKILLS" in static_block

    # Unrelated backend math file triggers ZERO auto skills across all roles
    for role in ("supervisor", "scout", "implementer", "judge"):
        dyn_none, dyn_slugs_none = render_dynamic_skills_block(
            repo, cfg, role=role, files=["src/math_utils.py"], text="Add median helper"
        )
        assert dyn_none == ""
        assert dyn_slugs_none == []

    # UI file triggers `ui-craft` ONLY
    dyn_ui, dyn_slugs_ui = render_dynamic_skills_block(
        repo, cfg, role="implementer", files=["src/components/BudgetCard.tsx"], text="Polish spacing"
    )
    assert dyn_slugs_ui == ["ui-craft"]
    assert "UI Craft" in dyn_ui

    # Auth/API file triggers `security-hygiene` on implementer and `security-audit` on judge
    _, sec_impl = render_dynamic_skills_block(
        repo, cfg, role="implementer", files=["src/api/auth_login.py"], text="Add login route"
    )
    _, sec_judge = render_dynamic_skills_block(
        repo, cfg, role="judge", files=["src/api/auth_login.py"], text="Add login route", has_screenshots=True
    )
    assert sec_impl == ["security-hygiene"]
    assert "security-audit" in sec_judge
    assert "visual-qa-critique" in sec_judge


def test_deterministic_skill_check_collection(tmp_path: Path) -> None:
    repo = _init_git_repo(tmp_path)
    cfg = FactoryConfig()
    cfg.skills.extra_dirs = []

    custom = repo / ".rice-paddy" / "skills" / "css-lint" / "SKILL.md"
    custom.parent.mkdir(parents=True, exist_ok=True)
    custom.write_text(
        "---\nname: css-lint\ndescription: Lint CSS\nload: auto\npaths: [\"*.css\"]\ncheck: npx stylelint '**/*.css'\n---\nKeep CSS clean.\n",
        encoding="utf-8",
    )
    cfg.skills.roles["implementer"].append("css-lint")

    assert collect_skill_check_commands(repo, cfg, files_changed=["src/app.py"]) == []
    assert collect_skill_check_commands(repo, cfg, files_changed=["src/styles.css"]) == [
        "npx stylelint '**/*.css'"
    ]


def test_config_roundtrip_and_cli_skills_commands(tmp_path: Path, capsys) -> None:
    repo = _init_git_repo(tmp_path)
    init_repo_config(repo, harness="mock")

    # Scaffold repo-local editable design-principles & project-goals
    created = scaffold_repo_skills(repo)
    assert len(created) == 2

    # Install a third-party SKILL.md folder from a local source via CLI and equip on scout
    ext_skill = tmp_path / "external_pack" / "perf-budget" / "SKILL.md"
    ext_skill.parent.mkdir(parents=True, exist_ok=True)
    ext_skill.write_text(
        "---\nname: perf-budget\ndescription: Measure latency budgets before optimizing.\nload: auto\nkeywords: [latency]\n---\nMeasure p95 first.\n",
        encoding="utf-8",
    )
    assert cli_main(["skills", "add", str(ext_skill.parent), "--role", "scout", "--repo", str(repo)]) == 0
    loaded = load_config(repo)
    assert "perf-budget" in loaded.skills.roles["scout"]

    # Unequip via CLI and verify config round-trip
    assert cli_main(["skills", "equip", "perf-budget", "--role", "scout", "--remove", "--repo", str(repo)]) == 0
    loaded2 = load_config(repo)
    assert "perf-budget" not in loaded2.skills.roles["scout"]
    assert "[skills.roles]" in render_config_toml(loaded2)

    # List JSON via CLI
    capsys.readouterr()
    assert cli_main(["skills", "list", "--json", "--repo", str(repo)]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["enabled"] is True
    assert any(s["slug"] == "perf-budget" and s["origin"] == "repo" for s in out["skills"])

    # Direct install helper still works on parent folder containing multiple SKILL.md
    installed = install_skills_from_source(repo, str(tmp_path / "external_pack"))
    assert installed == ["perf-budget"]


def test_pstack_skills_metadata_progressive_disclosure_and_single_source_map(tmp_path: Path) -> None:
    repo = _init_git_repo(tmp_path)
    cfg = FactoryConfig()
    cfg.skills.extra_dirs = []
    reg = discover_skills(repo, cfg.skills)

    # Single source of truth between config.py and skills.py
    assert DEFAULT_ROLE_SKILLS is DEFAULT_ROLE_SKILLS_MAP

    # Every configured default role skill must resolve to a real built-in skill
    for role, expected_slugs in DEFAULT_ROLE_SKILLS_MAP.items():
        assert get_role_skill_slugs(cfg.skills, role) == expected_slugs
        for slug in expected_slugs:
            assert slug in reg, f"Missing built-in skill {slug!r} for role {role!r}"

    # Verify the 6 pstack-distilled skills stay concise (< 1200 bytes) with exact load/roles
    expected_specs = {
        "root-cause-discipline": ("always", ["implementer", "judge"], False),
        "prove-it-works": ("always", ["implementer", "judge"], False),
        "laziness-and-focus": ("always", ["implementer", "scout", "judge"], False),
        "blast-radius-check": ("auto", ["implementer", "judge"], True),
        "model-the-domain": ("auto", ["implementer", "scout"], True),
        "encode-lessons-structurally": ("auto", ["scout", "implementer", "supervisor"], True),
    }
    for slug, (load_mode, roles, needs_keywords) in expected_specs.items():
        sk = reg[slug]
        assert sk.load == load_mode
        assert sk.roles == roles
        assert bool(sk.keywords) is needs_keywords
        raw_bytes = Path(sk.source_path).stat().st_size
        assert 0 < raw_bytes < 1200, f"{slug} is {raw_bytes} bytes (>= 1200)"

    # Static prefix for judge pins the always skills and skips auto skills
    _, judge_static = render_static_skills_prefix(repo, cfg, role="judge")
    assert {"laziness-and-focus", "root-cause-discipline", "prove-it-works"}.issubset(set(judge_static))
    assert "blast-radius-check" not in judge_static

    # Auto skills trigger selectively on matching task keywords only
    _, br_impl = render_dynamic_skills_block(
        repo, cfg, role="implementer", files=["src/core.py"], text="Refactor shared config schema"
    )
    _, br_judge = render_dynamic_skills_block(
        repo, cfg, role="judge", files=["src/core.py"], text="Refactor shared config schema"
    )
    assert "blast-radius-check" in br_impl
    assert "blast-radius-check" in br_judge

    _, md_impl = render_dynamic_skills_block(
        repo, cfg, role="implementer", files=["src/engine.py"], text="Fix workflow retry queue"
    )
    _, md_scout = render_dynamic_skills_block(
        repo, cfg, role="scout", files=["src/engine.py"], text="Fix workflow retry queue"
    )
    assert md_impl == ["model-the-domain"]
    assert md_scout == ["model-the-domain"]

    for role in ("supervisor", "scout", "implementer"):
        _, enc_slugs = render_dynamic_skills_block(
            repo, cfg, role=role, files=["src/check.py"], text="Prevent recurring regression with lint"
        )
        assert "encode-lessons-structurally" in enc_slugs
