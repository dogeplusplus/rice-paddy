"""Quantitative metric ratchet and experiment ledger for AI research, ML, and kernel engineering."""

from __future__ import annotations

import json
import re
import subprocess
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import MetricsConfig, factory_dir


@dataclass(slots=True)
class MetricEvalReport:
    enabled: bool = False
    executed: bool = False
    passed: bool = True
    skipped_reason: str = ""
    metric_name: str = ""
    direction: str = "min"
    value: float | None = None
    baseline: float | None = None
    delta: float | None = None
    improved: bool = False
    duration_seconds: float = 0.0
    stdout_tail: str = ""
    stderr_tail: str = ""
    summary: str = ""

    def to_prompt_block(self) -> str:
        if not self.enabled:
            return ""
        if not self.executed:
            return f"\nQuantitative Metric Benchmark: skipped ({self.skipped_reason})\n"
        status = "PASSED" if self.passed else "FAILED / REGRESSED"
        val_str = f"{self.value:.6g}" if self.value is not None else "n/a"
        base_str = f"{self.baseline:.6g}" if self.baseline is not None else "none (initial baseline)"
        delta_str = f"{self.delta:+.6g}" if self.delta is not None else "n/a"
        lines = [
            "\n=== QUANTITATIVE METRIC & BENCHMARK EVALUATION ===",
            f"Status: {status} | Metric: {self.metric_name} ({self.direction} is better)",
            f"Measured: {val_str} | Baseline: {base_str} | Delta: {delta_str} | Improved: {self.improved} ({self.duration_seconds:.2f}s)",
            f"Summary: {self.summary}",
        ]
        if self.stderr_tail:
            lines.append(f"Benchmark stderr tail:\n{self.stderr_tail[-600:]}")
        return "\n".join(lines) + "\n"


def extract_metric_value(output: str, metric_name: str, regex: str = "") -> float | None:
    """Extract a float metric from benchmark stdout via regex, JSON, or key=value lines."""
    if regex:
        matches = re.findall(regex, output)
        if matches:
            raw = matches[-1]
            if isinstance(raw, tuple):
                raw = raw[0]
            try:
                return float(raw)
            except (TypeError, ValueError):
                pass

    # Try parsing last JSON object/line containing metric_name
    for line in reversed(output.splitlines()):
        s = line.strip()
        if not s.startswith("{") or not s.endswith("}"):
            continue
        try:
            obj = json.loads(s)
            if isinstance(obj, dict) and metric_name in obj:
                return float(obj[metric_name])
            if isinstance(obj, dict) and isinstance(obj.get("metrics"), dict) and metric_name in obj["metrics"]:
                return float(obj["metrics"][metric_name])
        except (json.JSONDecodeError, TypeError, ValueError):
            continue

    # Fallback: key=value or key: value anywhere in stdout
    if metric_name:
        escaped = re.escape(metric_name)
        pat = rf"(?<![A-Za-z0-9_]){escaped}\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)"
        matches = re.findall(pat, output)
        if matches:
            try:
                return float(matches[-1])
            except ValueError:
                pass
    return None


def evaluate_metric_against_baseline(
    *,
    value: float,
    baseline: float | None,
    direction: str,
    max_regression_pct: float = 0.0,
    require_improvement: bool = False,
) -> tuple[bool, bool, float | None, str]:
    """Compare measured metric against baseline.

    Returns `(passed, improved, delta, summary)`.
    """
    is_min = direction.strip().lower() != "max"
    if baseline is None:
        return True, True, None, f"Established initial baseline {value:.6g}."

    delta = value - baseline
    improved = (value < baseline) if is_min else (value > baseline)

    if require_improvement:
        if improved:
            return True, True, delta, f"Improved over baseline ({baseline:.6g} -> {value:.6g}, delta {delta:+.6g})."
        return (
            False,
            False,
            delta,
            f"Did not improve over baseline ({baseline:.6g} -> {value:.6g}, delta {delta:+.6g}; require_improvement=true).",
        )

    tol = abs(baseline) * (max(0.0, max_regression_pct) / 100.0)
    if is_min:
        regressed = value > (baseline + tol)
    else:
        regressed = value < (baseline - tol)

    if regressed:
        return (
            False,
            False,
            delta,
            f"Metric regressed beyond {max_regression_pct:.2f}% tolerance ({baseline:.6g} -> {value:.6g}, delta {delta:+.6g}).",
        )
    if improved:
        return True, True, delta, f"Improved over baseline ({baseline:.6g} -> {value:.6g}, delta {delta:+.6g})."
    return True, False, delta, f"Within tolerance of baseline ({baseline:.6g} -> {value:.6g}, delta {delta:+.6g})."


def run_metric_benchmark(
    *,
    worktree_path: Path,
    cfg: MetricsConfig,
    baseline: float | None,
) -> MetricEvalReport:
    """Run the configured benchmark command and evaluate the target metric against baseline."""
    if not cfg.enabled:
        return MetricEvalReport(enabled=False, executed=False, passed=True, skipped_reason="metrics ratchet disabled")
    if not cfg.command.strip() or not cfg.metric_name.strip():
        return MetricEvalReport(
            enabled=True,
            executed=False,
            passed=True,
            skipped_reason="metrics.command or metrics.metric_name not configured",
        )

    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            cfg.command,
            cwd=worktree_path,
            shell=True,
            capture_output=True,
            text=True,
            timeout=max(10, cfg.timeout_seconds),
            check=False,
        )
    except subprocess.TimeoutExpired:
        dur = time.monotonic() - t0
        return MetricEvalReport(
            enabled=True,
            executed=True,
            passed=False,
            metric_name=cfg.metric_name,
            direction=cfg.direction,
            baseline=baseline,
            duration_seconds=dur,
            summary=f"Benchmark command timed out after {cfg.timeout_seconds}s.",
        )

    dur = time.monotonic() - t0
    stdout = proc.stdout or ""
    stderr = proc.stderr or ""
    if proc.returncode != 0:
        return MetricEvalReport(
            enabled=True,
            executed=True,
            passed=False,
            metric_name=cfg.metric_name,
            direction=cfg.direction,
            baseline=baseline,
            duration_seconds=dur,
            stdout_tail=stdout[-800:],
            stderr_tail=stderr[-800:],
            summary=f"Benchmark command exited with code {proc.returncode}.",
        )

    value = extract_metric_value(f"{stdout}\n{stderr}", cfg.metric_name, cfg.metric_regex)
    if value is None:
        return MetricEvalReport(
            enabled=True,
            executed=True,
            passed=False,
            metric_name=cfg.metric_name,
            direction=cfg.direction,
            baseline=baseline,
            duration_seconds=dur,
            stdout_tail=stdout[-800:],
            stderr_tail=stderr[-800:],
            summary=f"Could not parse metric `{cfg.metric_name}` from benchmark output.",
        )

    passed, improved, delta, summary = evaluate_metric_against_baseline(
        value=value,
        baseline=baseline,
        direction=cfg.direction,
        max_regression_pct=cfg.max_regression_pct,
        require_improvement=cfg.require_improvement,
    )
    return MetricEvalReport(
        enabled=True,
        executed=True,
        passed=passed,
        metric_name=cfg.metric_name,
        direction=cfg.direction,
        value=value,
        baseline=baseline,
        delta=delta,
        improved=improved,
        duration_seconds=dur,
        stdout_tail=stdout[-800:],
        stderr_tail=stderr[-800:],
        summary=summary,
    )


class ExperimentLedger:
    """Append-only scientific experiment log stored at `.factory/experiments.md`."""

    HEADER = (
        "# Experiment Ledger\n\n"
        "| Time (UTC) | Task | Hypothesis / Change | Metric | Value | Baseline | Delta | Outcome |\n"
        "|---|---|---|---|---:|---:|---:|---|\n"
    )

    def __init__(self, repo_path: Path) -> None:
        self.repo_path = repo_path.resolve()
        self.path = factory_dir(self.repo_path) / "experiments.md"

    def record(
        self,
        *,
        task_id: str,
        title: str,
        report: MetricEvalReport,
        outcome: str,
    ) -> None:
        if not report.executed:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if not self.path.exists():
            self.path.write_text(self.HEADER, encoding="utf-8")
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")
        safe_title = title.replace("|", "/").replace("\n", " ").strip()[:80]
        val_s = f"{report.value:.6g}" if report.value is not None else "n/a"
        base_s = f"{report.baseline:.6g}" if report.baseline is not None else "—"
        delta_s = f"{report.delta:+.6g}" if report.delta is not None else "—"
        row = f"| {ts} | `{task_id}` | {safe_title} | `{report.metric_name}` | {val_s} | {base_s} | {delta_s} | {outcome} |\n"
        with self.path.open("a", encoding="utf-8") as fh:
            fh.write(row)

    def read_for_prompt(self, max_entries: int = 15) -> str:
        if not self.path.exists():
            return ""
        lines = self.path.read_text(encoding="utf-8", errors="ignore").splitlines()
        rows = [ln for ln in lines if ln.startswith("| 20")]
        if not rows:
            return ""
        tail = rows[-max_entries:]
        return (
            "| Time (UTC) | Task | Hypothesis / Change | Metric | Value | Baseline | Delta | Outcome |\n"
            "|---|---|---|---|---:|---:|---:|---|\n"
            + "\n".join(tail)
        )
