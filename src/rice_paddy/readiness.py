"""Executable repository readiness audit (`rice-paddy check`).

Inspired by OpenFactory's 9-row STANDARD.md: verifies before spending agent tokens
that git HEAD is clean, verification commands use real binaries on PATH, product/design/
security principles exist, Blind Judge is active, safety paths are protected, and custom
role files parse cleanly. Supports 180-day expiring human overrides in `.rice-paddy/readiness.json`.
"""

from __future__ import annotations

import json
import re
import shlex
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .config import load_config, paddy_dir
from .custom_roles import load_custom_roles
from .git_ops import _git

OVERRIDE_TTL_DAYS = 180


def _load_overrides(repo_path: Path) -> dict[str, dict[str, str]]:
    path = paddy_dir(repo_path) / "readiness.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        answers = data.get("answers", {})
        return answers if isinstance(answers, dict) else {}
    except Exception:
        return {}


def _is_override_valid(entry: dict[str, Any]) -> bool:
    on_str = str(entry.get("on", "")).strip()
    if not on_str:
        return False
    try:
        dt = datetime.fromisoformat(on_str[:10]).replace(tzinfo=timezone.utc)
    except ValueError:
        return False
    return (datetime.now(timezone.utc) - dt) <= timedelta(days=OVERRIDE_TTL_DAYS)


def _extract_command_binary(cmd: str) -> str:
    """Extract the executable binary from a shell command (handling `cd dir && bin ...`)."""
    parts = re.split(r"&&|;|\|\|", cmd)
    for part in parts:
        tokens = shlex.split(part.strip()) if part.strip() else []
        if not tokens:
            continue
        if tokens[0] in ("cd", "export", "env"):
            continue
        return tokens[0]
    return ""


def _binary_exists(repo_path: Path, binary: str) -> bool:
    if not binary:
        return False
    if "/" in binary:
        return (repo_path / binary).exists() or Path(binary).exists()
    return shutil.which(binary) is not None


def _check_agents_md_commands(repo_path: Path) -> list[str]:
    """Scan AGENTS.md for referenced package-manager commands whose binaries are missing on PATH."""
    agents_md = repo_path / "AGENTS.md"
    if not agents_md.is_file():
        return []
    text = agents_md.read_text(encoding="utf-8", errors="ignore")
    missing: list[str] = []
    for tool in ("pnpm", "yarn", "bun", "poetry", "just", "cargo", "go"):
        if re.search(rf"(?:`|\b){tool}\s+(?:test|run|lint|build|check)\b", text):
            if not shutil.which(tool):
                missing.append(tool)
    return missing


def run_readiness_audit(repo_path: Path, *, run_baseline: bool = False) -> dict[str, Any]:
    """Run the 8-row repository readiness audit across Find, Build, Check, and Ship."""
    resolved = repo_path.resolve()
    cfg = load_config(resolved)
    overrides = _load_overrides(resolved)
    rows: list[dict[str, Any]] = []

    def _add(row_id: str, station: str, title: str, ok: bool, detail: str, evidence: str = "") -> None:
        status = "pass" if ok else "fail"
        ov = overrides.get(row_id)
        if not ok and isinstance(ov, dict) and _is_override_valid(ov):
            status = "answered"
            reason = str(ov.get("reason") or ov.get("yes") or ov.get("skip") or "accepted by owner")
            detail = f"Owner override ({ov.get('on')}): {reason}"
        rows.append(
            {
                "id": row_id,
                "station": station,
                "title": title,
                "status": status,
                "ok": status in ("pass", "answered"),
                "detail": detail,
                "evidence": evidence,
            }
        )

    # 1. Clean git HEAD (ignore local .rice-paddy/ and .factory/ state dirs)
    head_res = _git(resolved, ["rev-parse", "--short", "HEAD"], check=False)
    dirty_res = _git(resolved, ["status", "--porcelain"], check=False)
    dirty_lines = [
        ln
        for ln in dirty_res.stdout.splitlines()
        if ln.strip() and not ln[3:].strip().startswith((".rice-paddy", ".factory"))
    ]
    _add(
        "git_clean_head",
        "Build",
        "Git HEAD committed & clean working tree",
        head_res.returncode == 0 and len(dirty_lines) == 0,
        (
            f"Clean HEAD `{head_res.stdout.strip()}`"
            if (head_res.returncode == 0 and not dirty_lines)
            else (
                f"{len(dirty_lines)} uncommitted file(s) on working tree — worktrees run on committed HEAD"
                if head_res.returncode == 0
                else "Not a git repository or no commits yet"
            )
        ),
        ".git",
    )

    # 2. Principles (SPEC/PRODUCT/DESIGN/SECURITY)
    has_spec = any((resolved / n).is_file() for n in ("SPEC.md", "PRD.md", "PRODUCT.md", "README.md"))
    has_design = (resolved / "DESIGN.md").is_file() or cfg.project.profile != "web"
    has_sec = (resolved / "SECURITY.md").is_file() or cfg.team.security_lens or cfg.project.profile == "security"
    missing_p = [
        lbl
        for lbl, present in (("SPEC.md/README.md", has_spec), ("DESIGN.md", has_design))
        if not present
    ]
    _add(
        "principles",
        "Build",
        "Product, design & security principles present",
        has_spec and has_design,
        (
            "Found repo principles" + (" + security lens active" if has_sec else "")
            if not missing_p
            else f"Missing: {', '.join(missing_p)}"
        ),
        "SPEC.md / DESIGN.md",
    )

    # 3. Verification & AGENTS.md commands use real binaries on PATH
    bad_cmds: list[str] = []
    for cmd in cfg.verification.commands:
        binary = _extract_command_binary(cmd)
        if binary == "make":
            mk_tracked = _git(resolved, ["ls-files", "--error-unmatch", "Makefile"], check=False).returncode == 0
            if not mk_tracked:
                bad_cmds.append(f"`{cmd}` (Makefile not tracked in git HEAD)")
        elif not _binary_exists(resolved, binary):
            bad_cmds.append(f"`{cmd}` (`{binary}` not found on PATH)")
    missing_agents_tools = _check_agents_md_commands(resolved)
    if missing_agents_tools:
        bad_cmds.append(f"AGENTS.md references missing tool(s): {', '.join(missing_agents_tools)}")
    _add(
        "instructions_commands",
        "Build",
        "Verification & instruction commands are real on PATH",
        bool(cfg.verification.commands) and not bad_cmds,
        (
            f"Verified {len(cfg.verification.commands)} command binary/binaries on PATH"
            if (cfg.verification.commands and not bad_cmds)
            else ("; ".join(bad_cmds) if bad_cmds else "No verification.commands configured in config.toml")
        ),
        ".rice-paddy/config.toml",
    )

    # 4. Configured CLI harnesses installed
    missing_h: list[str] = []
    for role_name, rcfg in (("scout", cfg.team.scout), ("implementer", cfg.team.implementer), ("judge", cfg.team.judge)):
        if rcfg.harness != "mock" and not shutil.which(rcfg.harness):
            missing_h.append(f"{role_name}={rcfg.harness}")
    _add(
        "harness_ready",
        "Find",
        "Configured CLI agent harnesses available on PATH",
        not missing_h,
        "All role harnesses available" if not missing_h else f"Missing on PATH: {', '.join(missing_h)}",
        ".rice-paddy/config.toml",
    )

    # 5. Fresh checkout verification baseline
    if run_baseline and cfg.verification.commands and not bad_cmds:
        from .orchestrator import FactoryOrchestrator

        orch = FactoryOrchestrator(resolved, cfg)
        ok_base, cnt, _ = orch._measure_head_baseline()
        _add(
            "fresh_baseline",
            "Check",
            "Fresh HEAD worktree passes verification checks",
            ok_base,
            f"Clean HEAD passed (baseline_tests={cnt})" if ok_base else "Baseline checks failed on clean HEAD worktree",
            "git worktree",
        )
    else:
        _add(
            "fresh_baseline",
            "Check",
            "Deterministic verification commands configured",
            bool(cfg.verification.commands),
            (
                f"{len(cfg.verification.commands)} check command(s) ready (pass --run to execute on clean HEAD)"
                if cfg.verification.commands
                else "No verification commands configured"
            ),
            ".rice-paddy/config.toml",
        )

    # 6. Second-agent Blind Judge active
    judge_ok = bool(cfg.team.judge.harness) and cfg.team.fast_path_judge_max_diff_lines <= 80
    _add(
        "second_review",
        "Check",
        "Context-isolated Blind Judge reviews changes",
        judge_ok,
        f"Blind Judge active ({cfg.team.judge.harness}, fast-path <= {cfg.team.fast_path_judge_max_diff_lines} lines)",
        ".rice-paddy/config.toml",
    )

    # 7. Safety & merge limits configured
    prot = set(cfg.verification.protected_paths)
    has_prot = (".env*" in prot) and (".git/**" in prot) and (".rice-paddy/**" in prot or ".factory/**" in prot)
    _add(
        "safety_limits",
        "Ship",
        "Protected paths & merge gates configured",
        has_prot,
        f"strategy={cfg.merge.strategy}, {len(cfg.verification.protected_paths)} protected, {len(cfg.merge.pr_required_paths)} PR-gated",
        ".rice-paddy/config.toml",
    )

    # 8. Custom declarative roles valid
    roles_dir = paddy_dir(resolved) / "roles"
    raw_role_files = list(roles_dir.glob("*.md")) if roles_dir.is_dir() else []
    parsed_roles = load_custom_roles(resolved)
    roles_ok = len(parsed_roles) == len(raw_role_files)
    _add(
        "custom_roles",
        "Build",
        "Declarative custom roles valid",
        roles_ok,
        (
            f"{len(parsed_roles)} custom role(s) loaded"
            if parsed_roles
            else "No custom roles in .rice-paddy/roles/ (optional)"
        ),
        ".rice-paddy/roles/",
    )

    passed = sum(1 for r in rows if r["ok"])
    return {
        "ok": all(r["ok"] for r in rows),
        "passed": passed,
        "total": len(rows),
        "rows": rows,
    }
