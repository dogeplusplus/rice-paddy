"""Deterministic verification gates (zero-LLM): checks, diff guards, and monotonic ratchet."""

from __future__ import annotations

import fnmatch
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

from .config import VerificationConfig
from .models import CheckResult, VerificationReport

_HYDRATED_PATH_CACHE: str | None = None


def _build_verification_env() -> dict[str, str]:
    """Ensure verification subprocesses inherit the user's real toolchain PATH (nvm, bun, cargo, etc.)."""
    global _HYDRATED_PATH_CACHE
    env = dict(os.environ)
    if sys.platform != "darwin":
        return env
    if _HYDRATED_PATH_CACHE is None:
        cur = env.get("PATH", "")
        # Only query login shell if common user shims like nvm/node aren't already visible
        if shutil.which("npm") is None or shutil.which("node") is None:
            shell = env.get("SHELL") or "/bin/zsh"
            try:
                res = subprocess.run(
                    [shell, "-lic", 'printf "%s" "$PATH"'],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                extra = (res.stdout or "").strip()
            except Exception:
                extra = ""
            parts: list[str] = []
            for raw in (extra, cur):
                for seg in raw.split(":"):
                    seg = seg.strip()
                    if seg and seg not in parts:
                        parts.append(seg)
            _HYDRATED_PATH_CACHE = ":".join(parts) if parts else cur
        else:
            _HYDRATED_PATH_CACHE = cur
    env["PATH"] = _HYDRATED_PATH_CACHE
    return env


def _matches_protected(filepath: str, patterns: list[str]) -> bool:
    norm = filepath.replace("\\", "/")
    for pat in patterns:
        if fnmatch.fnmatch(norm, pat):
            return True
        # Also match directory prefix like ".factory/**"
        if pat.endswith("/**") and norm.startswith(pat[:-3].rstrip("/") + "/"):
            return True
    return False


def _extract_test_count(text: str, pattern: str) -> int | None:
    if not pattern:
        return None
    matches = re.findall(pattern, text)
    if not matches:
        return None
    nums: list[int] = []
    for m in matches:
        val = m[0] if isinstance(m, tuple) else m
        if str(val).isdigit():
            nums.append(int(val))
    # Use the final summary match rather than summing intermediate progress lines (e.g. Vitest).
    return nums[-1] if nums else None


def run_commands(
    worktree_path: Path,
    commands: list[str],
    *,
    timeout_seconds: int = 180,
) -> list[CheckResult]:
    results: list[CheckResult] = []
    ver_env = _build_verification_env()
    for cmd in commands:
        t0 = time.monotonic()
        try:
            proc = subprocess.run(
                cmd,
                cwd=worktree_path,
                shell=True,
                env=ver_env,
                capture_output=True,
                text=True,
                timeout=timeout_seconds,
                check=False,
            )
            dur = time.monotonic() - t0
            results.append(
                CheckResult(
                    command=cmd,
                    exit_code=proc.returncode,
                    passed=(proc.returncode == 0),
                    stdout=proc.stdout or "",
                    stderr=proc.stderr or "",
                    duration_seconds=dur,
                )
            )
        except subprocess.TimeoutExpired as exc:
            dur = time.monotonic() - t0
            results.append(
                CheckResult(
                    command=cmd,
                    exit_code=124,
                    passed=False,
                    stdout=(exc.stdout or "") if isinstance(exc.stdout, str) else "",
                    stderr=f"Command timed out after {timeout_seconds}s",
                    duration_seconds=dur,
                )
            )
    return results


def _sum_command_test_counts(checks: list[CheckResult], pattern: str) -> int | None:
    """Extract passing test counts per verification command and sum them cleanly.

    Ensures multi-suite repos (e.g. backend pytest + frontend vitest) track the
    combined test floor rather than letting the last command overwrite earlier ones.
    """
    total = 0
    found_any = False
    for c in checks:
        cnt = _extract_test_count(f"{c.stdout}\n{c.stderr}", pattern)
        if cnt is not None:
            total += cnt
            found_any = True
    return total if found_any else None


def detect_env_setup_failure(checks: list[CheckResult]) -> str:
    """Return a clear diagnostic if a verification failure is an env/config issue (not broken code).

    Detects missing binaries (`exit 127` / `command not found`) or missing Make targets
    so the orchestrator doesn't waste retries or compost valid implementations.
    """
    problems: list[str] = []
    for c in checks:
        if c.passed:
            continue
        blob = f"{c.stdout}\n{c.stderr}".lower()
        if c.exit_code == 127 or "command not found" in blob:
            problems.append(f"`{c.command}` failed: binary not found on PATH (exit {c.exit_code})")
        elif "no rule to make target" in blob:
            problems.append(f"`{c.command}` failed: Makefile target missing or untracked in git HEAD")
    return "; ".join(problems)


class DeterministicVerifier:
    """Runs purely deterministic checks to prevent hallucinated or regressing changes."""

    def __init__(self, cfg: VerificationConfig) -> None:
        self.cfg = cfg

    def measure_baseline(self, repo_path: Path) -> tuple[bool, int | None, list[CheckResult]]:
        checks = run_commands(
            repo_path,
            self.cfg.commands,
            timeout_seconds=self.cfg.command_timeout_seconds,
        )
        all_ok = all(c.passed for c in checks)
        test_count = _sum_command_test_counts(checks, self.cfg.ratchet_test_regex)
        return all_ok, test_count, checks

    def verify(
        self,
        *,
        worktree_path: Path,
        files_changed: list[str],
        diff_lines: int,
        baseline_test_count: int | None,
        contract_checks: list[str] | None = None,
        prod_diff_lines: int | None = None,
    ) -> VerificationReport:
        if not files_changed:
            return VerificationReport(
                passed=False,
                summary="No files were modified by the implementer.",
                diff_lines=0,
                files_changed=[],
            )

        protected_violations = [
            f for f in files_changed if _matches_protected(f, self.cfg.protected_paths)
        ]
        if protected_violations:
            return VerificationReport(
                passed=False,
                summary=f"Protected path violation: {', '.join(protected_violations)}",
                diff_lines=diff_lines,
                files_changed=files_changed,
                protected_violations=protected_violations,
            )

        size_warnings: list[str] = []
        if self.cfg.max_files_changed > 0 and len(files_changed) > self.cfg.max_files_changed:
            msg = (
                f"Diff touched {len(files_changed)} files, exceeding threshold "
                f"of {self.cfg.max_files_changed}."
            )
            if self.cfg.strict_diff_limits:
                return VerificationReport(
                    passed=False,
                    summary=msg,
                    diff_lines=diff_lines,
                    files_changed=files_changed,
                    size_warnings=[msg],
                )
            size_warnings.append(msg)

        effective_diff = prod_diff_lines if prod_diff_lines is not None else diff_lines
        if self.cfg.max_diff_lines > 0 and effective_diff > self.cfg.max_diff_lines:
            msg = (
                f"Production diff has {effective_diff} changed lines (total {diff_lines}), "
                f"exceeding threshold of {self.cfg.max_diff_lines}."
            )
            if self.cfg.strict_diff_limits:
                return VerificationReport(
                    passed=False,
                    summary=msg,
                    diff_lines=diff_lines,
                    files_changed=files_changed,
                    size_warnings=size_warnings + [msg],
                )
            size_warnings.append(msg)

        base_cmd_count = len(self.cfg.commands)
        all_commands = list(self.cfg.commands)
        for cc in contract_checks or []:
            if cc and cc not in all_commands:
                all_commands.append(cc)

        checks = run_commands(
            worktree_path,
            all_commands,
            timeout_seconds=self.cfg.command_timeout_seconds,
        )
        failed_checks = [c for c in checks if not c.passed]
        # Compute monotonic test ratchet ONLY from full-suite verification commands,
        # summing per-command counts so multi-suite monorepos track total passing tests.
        base_checks = checks[:base_cmd_count] if base_cmd_count > 0 else checks
        test_count = _sum_command_test_counts(base_checks, self.cfg.ratchet_test_regex)

        ratchet_violation = ""
        if (
            baseline_test_count is not None
            and test_count is not None
            and test_count < baseline_test_count
        ):
            ratchet_violation = (
                f"Monotonic test ratchet failed: {test_count} passing tests < "
                f"baseline {baseline_test_count}."
            )

        passed = (not failed_checks) and (not ratchet_violation)
        if passed:
            summary = f"All {len(checks)} deterministic check(s) passed ({diff_lines} diff lines, {len(files_changed)} files)."
            if size_warnings:
                summary += " [Large refactor — routed to Human PR]"
        elif failed_checks:
            names = ", ".join(f"`{c.command}` (exit {c.exit_code})" for c in failed_checks)
            summary = f"Deterministic checks failed: {names}"
        else:
            summary = ratchet_violation

        return VerificationReport(
            passed=passed,
            summary=summary,
            checks=checks,
            diff_lines=diff_lines,
            files_changed=files_changed,
            protected_violations=[],
            test_count=test_count,
            ratchet_violation=ratchet_violation,
            size_warnings=size_warnings,
        )
