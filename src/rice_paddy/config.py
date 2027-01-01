"""Configuration loading, serialization, and repository auto-discovery."""

from __future__ import annotations

import json
import shutil
import subprocess
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


DEFAULT_DOMAIN_GOAL = (
    "Improve code reliability, test coverage, and maintainability with small, verifiable changes."
)


@dataclass(slots=True)
class ProjectConfig:
    name: str = "repo"
    domain_goal: str = DEFAULT_DOMAIN_GOAL
    base_branch: str = "main"
    profile: str = "general"  # general | web | ai-research | ml-eng | kernel | data-eng | mlops | infra


@dataclass(slots=True)
class RoleHarnessConfig:
    harness: str = "pi"  # pi | claude | codex | opencode | mock
    model: str = ""
    economy_model: str = ""  # Used automatically when budget enters soft-throttle zone
    thinking: str = ""
    timeout_seconds: int = 300
    extra_args: list[str] = field(default_factory=list)


@dataclass(slots=True)
class MergePolicyConfig:
    strategy: str = "tiered"  # "auto" | "tiered" | "pr_only"
    auto_merge_max_diff_lines: int = 500
    auto_merge_max_files: int = 12
    auto_merge_min_confidence: float = 0.80
    pr_required_paths: list[str] = field(
        default_factory=lambda: [
            "**/auth*",
            "**/security*",
            "**/migrations/**",
            "pyproject.toml",
            "package.json",
        ]
    )
    open_github_pr: bool = True


@dataclass(slots=True)
class SandboxConfig:
    enabled: bool = False  # macOS sandbox-exec write confinement to worktree
    allow_network: bool = True


@dataclass(slots=True)
class TeamConfig:
    mode: str = "lean"  # "lean" | "scaled"
    min_backlog: int = 2
    max_attempts_per_task: int = 3
    max_consecutive_failures: int = 3
    parallel_workers: int = 1
    judge_reviewers: int = 1
    second_judge_on_scaled: bool = False
    idle_when_milestones_done: bool = True
    fast_path_judge_max_diff_lines: int = 35
    security_lens: bool = False  # Layer Security Engineer guidance/audit onto Implementer & Blind Judge for any profile
    scout: RoleHarnessConfig = field(
        default_factory=lambda: RoleHarnessConfig(harness="pi", timeout_seconds=180)
    )
    implementer: RoleHarnessConfig = field(
        default_factory=lambda: RoleHarnessConfig(harness="pi", timeout_seconds=420)
    )
    judge: RoleHarnessConfig = field(
        default_factory=lambda: RoleHarnessConfig(harness="pi", timeout_seconds=180)
    )
    judge2: RoleHarnessConfig = field(
        default_factory=lambda: RoleHarnessConfig(harness="pi", timeout_seconds=180)
    )


@dataclass(slots=True)
class BudgetConfig:
    window_hours: float = 5.0
    max_tokens_per_window: int = 1_500_000
    max_requests_per_window: int = 120
    max_tokens_per_task: int = 350_000
    max_usd_per_day: float = 40.0
    soft_throttle_ratio: float = 0.80
    cooldown_seconds_on_rate_limit: int = 300
    cycle_sleep_seconds: int = 15
    throttled_sleep_seconds: int = 90


@dataclass(slots=True)
class VerificationConfig:
    commands: list[str] = field(default_factory=list)
    protected_paths: list[str] = field(
        default_factory=lambda: [
            ".rice-paddy/**",
            ".factory/**",
            ".git/**",
            ".github/workflows/**",
            ".env*",
        ]
    )
    max_diff_lines: int = 1000
    max_files_changed: int = 20
    strict_diff_limits: bool = False  # False = soft PR-review gate (allows big refactors); True = hard verify fail
    command_timeout_seconds: int = 180
    ratchet_test_regex: str = r"(\d+)\s+passed"


@dataclass(slots=True)
class VisualEvalConfig:
    """Live Playwright browser evaluation + holdout scenarios + multimodal taste judge."""

    enabled: bool = False
    dev_command: str = ""
    url_template: str = "http://127.0.0.1:{port}/"
    ready_timeout_seconds: int = 20
    viewports: list[str] = field(default_factory=lambda: ["1280x800", "390x844"])
    scenarios_dir: str = ".rice-paddy/scenarios"
    fail_on_http_5xx: bool = True
    taste_rubric: str = (
        "Grade the live rendered UI like a Lead Product Designer: clear visual hierarchy, "
        "legible typography and WCAG AA contrast, zero overlapping or clipped controls, "
        "deliberate aesthetic craft (reject barebones/generic AI slop), and real end-to-end "
        "functionality (reject silent mocks or dead buttons)."
    )


@dataclass(slots=True)
class MetricsConfig:
    """Quantitative metric ratchet & benchmark gate for research, ML, and kernel repos."""

    enabled: bool = False
    command: str = ""
    metric_name: str = ""
    direction: str = "min"  # "min" (loss/latency/error) | "max" (accuracy/tflops/throughput)
    metric_regex: str = ""
    max_regression_pct: float = 0.0
    require_improvement: bool = False
    timeout_seconds: int = 300
    serialize_execution: bool = True


DEFAULT_ROLE_SKILLS_MAP: dict[str, list[str]] = {
    "supervisor": [
        "project-goals",
        "design-principles",
        "vertical-slice-slicing",
        "empirical-research",
        "encode-lessons-structurally",
    ],
    "scout": [
        "project-goals",
        "design-principles",
        "anti-slop-gate",
        "laziness-and-focus",
        "empirical-research",
        "model-the-domain",
        "encode-lessons-structurally",
    ],
    "implementer": [
        "design-principles",
        "laziness-and-focus",
        "root-cause-discipline",
        "prove-it-works",
        "tdd-behavior-first",
        "model-the-domain",
        "blast-radius-check",
        "encode-lessons-structurally",
        "ui-craft",
        "security-hygiene",
    ],
    "judge": [
        "unslop-review",
        "project-goals",
        "design-principles",
        "laziness-and-focus",
        "root-cause-discipline",
        "prove-it-works",
        "blast-radius-check",
        "security-audit",
        "visual-qa-critique",
    ],
    "verifier": [],
}


@dataclass(slots=True)
class SkillsConfig:
    enabled: bool = True
    extra_dirs: list[str] = field(default_factory=lambda: ["~/.agents/skills"])
    max_skill_chars: int = 3000
    roles: dict[str, list[str]] = field(
        default_factory=lambda: {k: list(v) for k, v in DEFAULT_ROLE_SKILLS_MAP.items()}
    )


@dataclass(slots=True)
class FactoryConfig:
    project: ProjectConfig = field(default_factory=ProjectConfig)
    team: TeamConfig = field(default_factory=TeamConfig)
    budget: BudgetConfig = field(default_factory=BudgetConfig)
    verification: VerificationConfig = field(default_factory=VerificationConfig)
    merge: MergePolicyConfig = field(default_factory=MergePolicyConfig)
    sandbox: SandboxConfig = field(default_factory=SandboxConfig)
    visual: VisualEvalConfig = field(default_factory=VisualEvalConfig)
    metrics: MetricsConfig = field(default_factory=MetricsConfig)
    skills: SkillsConfig = field(default_factory=SkillsConfig)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FactoryConfig:
        proj_d = data.get("project", {})
        team_d = data.get("team", {})
        budget_d = data.get("budget", {})
        ver_d = data.get("verification", {})
        merge_d = data.get("merge", {})
        sandbox_d = data.get("sandbox", {})
        vis_d = data.get("visual", {})
        met_d = data.get("metrics", {})
        skills_d = data.get("skills", {})
        raw_skill_roles = skills_d.get("roles", {}) if isinstance(skills_d.get("roles"), dict) else {}
        skill_roles: dict[str, list[str]] = {
            k: list(v) for k, v in DEFAULT_ROLE_SKILLS_MAP.items()
        }
        for rkey, rvals in raw_skill_roles.items():
            if isinstance(rvals, list):
                skill_roles[str(rkey).lower().strip()] = [
                    str(x).strip().lower() for x in rvals if str(x).strip()
                ]

        def _role(raw: dict[str, Any] | None, default_timeout: int) -> RoleHarnessConfig:
            raw = raw or {}
            return RoleHarnessConfig(
                harness=str(raw.get("harness", "pi")),
                model=str(raw.get("model", "")),
                economy_model=str(raw.get("economy_model", "")),
                thinking=str(raw.get("thinking", "")),
                timeout_seconds=int(raw.get("timeout_seconds", default_timeout)),
                extra_args=[str(x) for x in raw.get("extra_args", [])],
            )

        return cls(
            project=ProjectConfig(
                name=str(proj_d.get("name", "repo")),
                domain_goal=str(
                    proj_d.get(
                        "domain_goal",
                        DEFAULT_DOMAIN_GOAL,
                    )
                ),
                base_branch=str(proj_d.get("base_branch", "main")),
                profile=str(proj_d.get("profile", "general")),
            ),
            team=TeamConfig(
                mode=str(team_d.get("mode", "lean")),
                min_backlog=int(team_d.get("min_backlog", 2)),
                max_attempts_per_task=int(team_d.get("max_attempts_per_task", 3)),
                max_consecutive_failures=int(team_d.get("max_consecutive_failures", 3)),
                parallel_workers=max(1, min(6, int(team_d.get("parallel_workers", 1)))),
                judge_reviewers=max(
                    1,
                    min(
                        2,
                        int(
                            team_d.get(
                                "judge_reviewers",
                                2 if bool(team_d.get("second_judge_on_scaled", False)) else 1,
                            )
                        ),
                    ),
                ),
                second_judge_on_scaled=bool(team_d.get("second_judge_on_scaled", False)),
                idle_when_milestones_done=bool(team_d.get("idle_when_milestones_done", True)),
                fast_path_judge_max_diff_lines=max(0, int(team_d.get("fast_path_judge_max_diff_lines", 35))),
                security_lens=bool(team_d.get("security_lens", False)),
                scout=_role(team_d.get("scout"), 180),
                implementer=_role(team_d.get("implementer"), 420),
                judge=_role(team_d.get("judge"), 180),
                judge2=_role(team_d.get("judge2") or team_d.get("judge"), 180),
            ),
            budget=BudgetConfig(
                window_hours=float(budget_d.get("window_hours", 5.0)),
                max_tokens_per_window=int(budget_d.get("max_tokens_per_window", 400_000)),
                max_requests_per_window=int(budget_d.get("max_requests_per_window", 45)),
                max_tokens_per_task=int(budget_d.get("max_tokens_per_task", 120_000)),
                max_usd_per_day=float(budget_d.get("max_usd_per_day", 15.0)),
                soft_throttle_ratio=float(budget_d.get("soft_throttle_ratio", 0.80)),
                cooldown_seconds_on_rate_limit=int(
                    budget_d.get("cooldown_seconds_on_rate_limit", 300)
                ),
                cycle_sleep_seconds=int(budget_d.get("cycle_sleep_seconds", 15)),
                throttled_sleep_seconds=int(budget_d.get("throttled_sleep_seconds", 90)),
            ),
            verification=VerificationConfig(
                commands=[str(x) for x in ver_d.get("commands", [])],
                protected_paths=[
                    str(x)
                    for x in ver_d.get(
                        "protected_paths",
                        [".rice-paddy/**", ".factory/**", ".git/**", ".github/workflows/**", ".env*"],
                    )
                ],
                max_diff_lines=int(ver_d.get("max_diff_lines", 1000)),
                max_files_changed=int(ver_d.get("max_files_changed", 20)),
                strict_diff_limits=bool(ver_d.get("strict_diff_limits", False)),
                command_timeout_seconds=int(ver_d.get("command_timeout_seconds", 180)),
                ratchet_test_regex=str(ver_d.get("ratchet_test_regex", r"(\d+)\s+passed")),
            ),
            merge=MergePolicyConfig(
                strategy=str(merge_d.get("strategy", "tiered")),
                auto_merge_max_diff_lines=int(merge_d.get("auto_merge_max_diff_lines", 500)),
                auto_merge_max_files=int(merge_d.get("auto_merge_max_files", 12)),
                auto_merge_min_confidence=float(merge_d.get("auto_merge_min_confidence", 0.80)),
                pr_required_paths=[
                    str(x)
                    for x in merge_d.get(
                        "pr_required_paths",
                        [
                            "**/auth*",
                            "**/security*",
                            "**/migrations/**",
                            "pyproject.toml",
                            "package.json",
                        ],
                    )
                ],
                open_github_pr=bool(merge_d.get("open_github_pr", True)),
            ),
            sandbox=SandboxConfig(
                enabled=bool(sandbox_d.get("enabled", False)),
                allow_network=bool(sandbox_d.get("allow_network", True)),
            ),
            visual=VisualEvalConfig(
                enabled=bool(vis_d.get("enabled", False)),
                dev_command=str(vis_d.get("dev_command", "")),
                url_template=str(vis_d.get("url_template", "http://127.0.0.1:{port}/")),
                ready_timeout_seconds=int(vis_d.get("ready_timeout_seconds", 20)),
                viewports=[str(x) for x in vis_d.get("viewports", ["1280x800", "390x844"])],
                scenarios_dir=str(vis_d.get("scenarios_dir", ".rice-paddy/scenarios")),
                fail_on_http_5xx=bool(vis_d.get("fail_on_http_5xx", True)),
                taste_rubric=str(vis_d.get("taste_rubric", VisualEvalConfig().taste_rubric)),
            ),
            metrics=MetricsConfig(
                enabled=bool(met_d.get("enabled", False)),
                command=str(met_d.get("command", "")),
                metric_name=str(met_d.get("metric_name", "")),
                direction=str(met_d.get("direction", "min")),
                metric_regex=str(met_d.get("metric_regex", "")),
                max_regression_pct=float(met_d.get("max_regression_pct", 0.0)),
                require_improvement=bool(met_d.get("require_improvement", False)),
                timeout_seconds=int(met_d.get("timeout_seconds", 300)),
                serialize_execution=bool(met_d.get("serialize_execution", True)),
            ),
            skills=SkillsConfig(
                enabled=bool(skills_d.get("enabled", True)),
                extra_dirs=[
                    str(x)
                    for x in skills_d.get("extra_dirs", ["~/.agents/skills"])
                    if str(x).strip()
                ],
                max_skill_chars=max(400, int(skills_d.get("max_skill_chars", 3000))),
                roles=skill_roles,
            ),
        )


def paddy_dir(repo_path: Path) -> Path:
    """Return `.rice-paddy/` for new repos, falling back to legacy `.factory/` if already initialized."""
    root = repo_path.resolve()
    rp = root / ".rice-paddy"
    legacy = root / ".factory"
    if not rp.exists() and legacy.exists():
        return legacy
    return rp


# Backwards-compatible alias
factory_dir = paddy_dir


def config_path(repo_path: Path) -> Path:
    return factory_dir(repo_path) / "config.toml"


def db_path(repo_path: Path) -> Path:
    return factory_dir(repo_path) / "state.db"


def load_config(repo_path: Path) -> FactoryConfig:
    path = config_path(repo_path)
    if not path.exists():
        raise FileNotFoundError(
            f"No factory config found at {path}. Run `rice-paddy init {repo_path}` first."
        )
    with path.open("rb") as fh:
        data = tomllib.load(fh)
    return FactoryConfig.from_dict(data)


def _detect_base_branch(repo_path: Path) -> str:
    res = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        cwd=repo_path,
        capture_output=True,
        text=True,
        check=False,
    )
    branch = res.stdout.strip()
    if res.returncode == 0 and branch and branch != "HEAD":
        return branch
    return "main"


def _resolve_pytest_cmd(repo_path: Path) -> str:
    if (repo_path / ".venv" / "bin" / "pytest").exists():
        return ".venv/bin/pytest"
    if shutil.which("pytest"):
        return "pytest"
    return "python3 -m pytest"


def _resolve_node_runner(subdir: Path) -> str:
    if (subdir / "pnpm-lock.yaml").exists() and shutil.which("pnpm"):
        return "pnpm"
    if (subdir / "yarn.lock").exists() and shutil.which("yarn"):
        return "yarn"
    if (subdir / "bun.lockb").exists() and shutil.which("bun"):
        return "bun"
    return "npm"


def _is_git_tracked(repo_path: Path, rel_path: str) -> bool:
    res = subprocess.run(
        ["git", "ls-files", "--error-unmatch", rel_path],
        cwd=repo_path,
        capture_output=True,
        text=True,
        check=False,
    )
    return res.returncode == 0


def detect_verification_commands(repo_path: Path) -> list[str]:
    """Inspect a repository (single-package or monorepo) and infer PATH-safe verification commands."""
    commands: list[str] = []
    pyproject = repo_path / "pyproject.toml"
    pkg_json = repo_path / "package.json"
    cargo_toml = repo_path / "Cargo.toml"
    go_mod = repo_path / "go.mod"

    if pyproject.exists():
        text = pyproject.read_text(encoding="utf-8", errors="ignore")
        if "ruff" in text and shutil.which("ruff"):
            commands.append("ruff check .")
        if (
            "pytest" in text
            or (repo_path / "tests").exists()
            or any(repo_path.glob("test_*.py"))
            or any(repo_path.glob("*_test.py"))
        ):
            commands.append(f"{_resolve_pytest_cmd(repo_path)} -q")
        elif not commands:
            commands.append("python3 -m unittest discover")

    if pkg_json.exists():
        try:
            pkg = json.loads(pkg_json.read_text(encoding="utf-8"))
            scripts = pkg.get("scripts", {})
            runner = _resolve_node_runner(repo_path)
            for key in ("typecheck", "lint", "test", "build"):
                if key in scripts:
                    commands.append(f"{runner} run {key}")
        except json.JSONDecodeError:
            pass

    # Monorepo detection (e.g. backend/ + frontend/, server/ + web/, api/ + client/)
    if not commands:
        for sub_name in ("backend", "server", "api"):
            sub = repo_path / sub_name
            if sub.is_dir() and ((sub / "tests").is_dir() or (sub / "pyproject.toml").is_file()):
                py_cmd = _resolve_pytest_cmd(repo_path)
                test_arg = f"{sub_name}/tests" if (sub / "tests").is_dir() else sub_name
                commands.append(f"{py_cmd} {test_arg} -x -q")
                break
        for sub_name in ("frontend", "web", "client", "app"):
            sub = repo_path / sub_name
            sub_pkg = sub / "package.json"
            if sub_pkg.is_file():
                try:
                    pkg = json.loads(sub_pkg.read_text(encoding="utf-8"))
                    scripts = pkg.get("scripts", {})
                    runner = _resolve_node_runner(sub)
                    if "test" in scripts:
                        commands.append(f"cd {sub_name} && {runner} test")
                        break
                except json.JSONDecodeError:
                    pass

    if cargo_toml.exists() and shutil.which("cargo"):
        commands.append("cargo test --quiet")

    if go_mod.exists() and shutil.which("go"):
        commands.append("go test ./...")

    if not commands and (repo_path / "Makefile").exists() and _is_git_tracked(repo_path, "Makefile"):
        mk = (repo_path / "Makefile").read_text(encoding="utf-8", errors="ignore")
        if "\ntest:" in mk or mk.startswith("test:"):
            commands.append("make test")

    return commands


def _toml_str(value: str) -> str:
    return json.dumps(value)


def _toml_list(items: list[str]) -> str:
    return "[" + ", ".join(_toml_str(i) for i in items) + "]"


def render_config_toml(cfg: FactoryConfig) -> str:
    lines = [
        "[project]",
        f"name = {_toml_str(cfg.project.name)}",
        f"domain_goal = {_toml_str(cfg.project.domain_goal)}",
        f"base_branch = {_toml_str(cfg.project.base_branch)}",
        f"profile = {_toml_str(cfg.project.profile)}",
        "",
        "[team]",
        f"mode = {_toml_str(cfg.team.mode)}",
        f"min_backlog = {cfg.team.min_backlog}",
        f"max_attempts_per_task = {cfg.team.max_attempts_per_task}",
        f"max_consecutive_failures = {cfg.team.max_consecutive_failures}",
        f"parallel_workers = {cfg.team.parallel_workers}",
        f"judge_reviewers = {cfg.team.judge_reviewers}",
        f"second_judge_on_scaled = {'true' if cfg.team.second_judge_on_scaled else 'false'}",
        f"idle_when_milestones_done = {'true' if cfg.team.idle_when_milestones_done else 'false'}",
        f"fast_path_judge_max_diff_lines = {cfg.team.fast_path_judge_max_diff_lines}",
        f"security_lens = {'true' if cfg.team.security_lens else 'false'}",
        "",
    ]

    for role_name, role_cfg in (
        ("scout", cfg.team.scout),
        ("implementer", cfg.team.implementer),
        ("judge", cfg.team.judge),
        ("judge2", cfg.team.judge2),
    ):
        lines.extend(
            [
                f"[team.{role_name}]",
                f"harness = {_toml_str(role_cfg.harness)}",
                f"model = {_toml_str(role_cfg.model)}",
                f"economy_model = {_toml_str(role_cfg.economy_model)}",
                f"thinking = {_toml_str(role_cfg.thinking)}",
                f"timeout_seconds = {role_cfg.timeout_seconds}",
                f"extra_args = {_toml_list(role_cfg.extra_args)}",
                "",
            ]
        )

    lines.extend(
        [
            "[budget]",
            f"window_hours = {cfg.budget.window_hours}",
            f"max_tokens_per_window = {cfg.budget.max_tokens_per_window}",
            f"max_requests_per_window = {cfg.budget.max_requests_per_window}",
            f"max_tokens_per_task = {cfg.budget.max_tokens_per_task}",
            f"max_usd_per_day = {cfg.budget.max_usd_per_day}",
            f"soft_throttle_ratio = {cfg.budget.soft_throttle_ratio}",
            f"cooldown_seconds_on_rate_limit = {cfg.budget.cooldown_seconds_on_rate_limit}",
            f"cycle_sleep_seconds = {cfg.budget.cycle_sleep_seconds}",
            f"throttled_sleep_seconds = {cfg.budget.throttled_sleep_seconds}",
            "",
            "[verification]",
            f"commands = {_toml_list(cfg.verification.commands)}",
            f"protected_paths = {_toml_list(cfg.verification.protected_paths)}",
            f"max_diff_lines = {cfg.verification.max_diff_lines}",
            f"max_files_changed = {cfg.verification.max_files_changed}",
            f"strict_diff_limits = {'true' if cfg.verification.strict_diff_limits else 'false'}",
            f"command_timeout_seconds = {cfg.verification.command_timeout_seconds}",
            f"ratchet_test_regex = {_toml_str(cfg.verification.ratchet_test_regex)}",
            "",
            "[merge]",
            f"strategy = {_toml_str(cfg.merge.strategy)}",
            f"auto_merge_max_diff_lines = {cfg.merge.auto_merge_max_diff_lines}",
            f"auto_merge_max_files = {cfg.merge.auto_merge_max_files}",
            f"auto_merge_min_confidence = {cfg.merge.auto_merge_min_confidence}",
            f"pr_required_paths = {_toml_list(cfg.merge.pr_required_paths)}",
            f"open_github_pr = {'true' if cfg.merge.open_github_pr else 'false'}",
            "",
            "[sandbox]",
            f"enabled = {'true' if cfg.sandbox.enabled else 'false'}",
            f"allow_network = {'true' if cfg.sandbox.allow_network else 'false'}",
            "",
            "[visual]",
            f"enabled = {'true' if cfg.visual.enabled else 'false'}",
            f"dev_command = {_toml_str(cfg.visual.dev_command)}",
            f"url_template = {_toml_str(cfg.visual.url_template)}",
            f"ready_timeout_seconds = {cfg.visual.ready_timeout_seconds}",
            f"viewports = {_toml_list(cfg.visual.viewports)}",
            f"scenarios_dir = {_toml_str(cfg.visual.scenarios_dir)}",
            f"fail_on_http_5xx = {'true' if cfg.visual.fail_on_http_5xx else 'false'}",
            f"taste_rubric = {_toml_str(cfg.visual.taste_rubric)}",
            "",
            "[metrics]",
            f"enabled = {'true' if cfg.metrics.enabled else 'false'}",
            f"command = {_toml_str(cfg.metrics.command)}",
            f"metric_name = {_toml_str(cfg.metrics.metric_name)}",
            f"direction = {_toml_str(cfg.metrics.direction)}",
            f"metric_regex = {_toml_str(cfg.metrics.metric_regex)}",
            f"max_regression_pct = {cfg.metrics.max_regression_pct}",
            f"require_improvement = {'true' if cfg.metrics.require_improvement else 'false'}",
            f"timeout_seconds = {cfg.metrics.timeout_seconds}",
            f"serialize_execution = {'true' if cfg.metrics.serialize_execution else 'false'}",
            "",
            "[skills]",
            f"enabled = {'true' if cfg.skills.enabled else 'false'}",
            f"extra_dirs = {_toml_list(cfg.skills.extra_dirs)}",
            f"max_skill_chars = {cfg.skills.max_skill_chars}",
            "",
            "[skills.roles]",
            *[
                f"{rk} = {_toml_list(cfg.skills.roles.get(rk, []))}"
                for rk in ("supervisor", "scout", "implementer", "judge", "verifier")
            ],
            "",
        ]
    )
    return "\n".join(lines)


def init_repo_config(
    repo_path: Path,
    *,
    harness: str = "pi",
    judge_harness: str | None = None,
    domain_goal: str | None = None,
    commands: list[str] | None = None,
    profile: str | None = None,
    force: bool = False,
) -> Path:
    from .profiles import detect_profile, get_profile

    repo = repo_path.resolve()
    fdir = factory_dir(repo)
    fdir.mkdir(parents=True, exist_ok=True)
    cpath = config_path(repo)
    if cpath.exists() and not force:
        return cpath

    prof_name = detect_profile(repo) if (not profile or profile == "auto") else profile
    prof = get_profile(prof_name)
    detected = commands if commands is not None else (detect_verification_commands(repo) or list(prof.default_commands))
    cfg = FactoryConfig(
        project=ProjectConfig(
            name=repo.name,
            domain_goal=domain_goal or prof.default_goal,
            base_branch=_detect_base_branch(repo),
            profile=prof.name,
        ),
        team=TeamConfig(
            mode="scaled" if prof.recommended_workers > 1 else "lean",
            parallel_workers=prof.recommended_workers,
            fast_path_judge_max_diff_lines=0 if harness == "mock" else 35,
            security_lens=(prof.name == "security"),
            scout=RoleHarnessConfig(harness=harness, timeout_seconds=180),
            implementer=RoleHarnessConfig(harness=harness, timeout_seconds=420),
            judge=RoleHarnessConfig(harness=judge_harness or harness, timeout_seconds=180),
            judge2=RoleHarnessConfig(harness=judge_harness or harness, timeout_seconds=180),
        ),
        verification=VerificationConfig(
            commands=detected,
            protected_paths=list(prof.protected_paths),
            command_timeout_seconds=prof.command_timeout_seconds,
        ),
        merge=MergePolicyConfig(
            strategy=prof.merge_strategy,
            pr_required_paths=list(prof.pr_required_paths),
        ),
        visual=VisualEvalConfig(enabled=prof.enable_visual),
        metrics=MetricsConfig(
            enabled=prof.enable_metrics,
            direction=prof.default_metric_direction,
            require_improvement=prof.require_metric_improvement,
            timeout_seconds=prof.command_timeout_seconds,
        ),
    )
    cpath.write_text(render_config_toml(cfg), encoding="utf-8")

    gitignore = repo / ".gitignore"
    if gitignore.exists():
        content = gitignore.read_text(encoding="utf-8", errors="ignore")
        if ".rice-paddy/" not in content:
            with gitignore.open("a", encoding="utf-8") as fh:
                if content and not content.endswith("\n"):
                    fh.write("\n")
                fh.write(".rice-paddy/\n")
    return cpath
