"""Tests for engineering discipline profiles, quantitative metric ratchets, and experiment ledger."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from rice_paddy.cli import main as cli_main
from rice_paddy.config import MetricsConfig, config_path, init_repo_config, load_config, render_config_toml
from rice_paddy.harness import MockHarness, create_harness
from rice_paddy.metrics import (
    ExperimentLedger,
    MetricEvalReport,
    evaluate_metric_against_baseline,
    extract_metric_value,
    run_metric_benchmark,
)
from rice_paddy.models import Task, VerificationReport
from rice_paddy.profiles import PROFILES, detect_profile, get_profile
from rice_paddy.roles import build_blind_judge_prompt, run_scout


def _make_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "README.md").write_text("# Test Repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)


def test_discipline_profiles_init_and_toml_roundtrip(tmp_path: Path) -> None:
    assert cli_main(["profiles"]) == 0
    assert {"general", "web", "ai-research", "ml-eng", "kernel", "data-eng", "mlops", "infra"} <= set(PROFILES.keys())
    assert get_profile("triton").name == "kernel"
    assert get_profile("research").name == "ai-research"
    assert get_profile("iac").name == "infra"

    # Kernel repo auto-detection + init
    krepo = tmp_path / "flash_kernel"
    _make_repo(krepo)
    (krepo / "kernels").mkdir()
    (krepo / "kernels" / "rmsnorm.cu").write_text("// cuda kernel\n", encoding="utf-8")
    assert detect_profile(krepo) == "kernel"

    assert cli_main(["init", str(krepo), "--harness", "mock", "--profile", "kernel"]) == 0
    cfg = load_config(krepo)
    assert cfg.project.profile == "kernel"
    assert cfg.metrics.enabled is True
    assert cfg.team.parallel_workers == 1
    assert "**/reference*" in cfg.verification.protected_paths

    # Roundtrip [metrics] config
    cfg.metrics.command = "python bench.py"
    cfg.metrics.metric_name = "latency_ms"
    cfg.metrics.direction = "min"
    cfg.metrics.require_improvement = True
    config_path(krepo).write_text(render_config_toml(cfg), encoding="utf-8")
    reloaded = load_config(krepo)
    assert reloaded.metrics.command == "python bench.py"
    assert reloaded.metrics.metric_name == "latency_ms"
    assert reloaded.metrics.require_improvement is True

    # Infra repo enforces pr_only merge strategy
    irepo = tmp_path / "cloud_infra"
    _make_repo(irepo)
    (irepo / "main.tf").write_text('resource "null_resource" "x" {}\n', encoding="utf-8")
    assert detect_profile(irepo) == "infra"
    init_repo_config(irepo, harness="mock", profile="infra")
    icfg = load_config(irepo)
    assert icfg.merge.strategy == "pr_only"
    assert "**/*.tf" in icfg.merge.pr_required_paths


def test_metric_extraction_ratchet_and_experiment_ledger(tmp_path: Path) -> None:
    assert extract_metric_value('{"val_loss": 1.384}', "val_loss") == 1.384
    assert extract_metric_value("step 100 | tflops=192.5\n", "tflops") == 192.5
    assert extract_metric_value("p99 latency: 4.25 ms", "latency", r"latency:\s*([0-9.]+)") == 4.25

    # Min direction with require_improvement=True
    passed, improved, delta, _ = evaluate_metric_against_baseline(
        value=1.35, baseline=1.40, direction="min", require_improvement=True
    )
    assert passed is True and improved is True and delta is not None and delta < 0

    passed2, improved2, _, _ = evaluate_metric_against_baseline(
        value=1.42, baseline=1.40, direction="min", require_improvement=True
    )
    assert passed2 is False and improved2 is False

    # Max direction with 2% tolerance
    passed3, improved3, _, _ = evaluate_metric_against_baseline(
        value=99.0, baseline=100.0, direction="max", max_regression_pct=2.0, require_improvement=False
    )
    assert passed3 is True and improved3 is False

    # Live run_metric_benchmark execution + ExperimentLedger
    repo = tmp_path / "bench_repo"
    _make_repo(repo)
    mcfg = MetricsConfig(
        enabled=True,
        command='python3 -c \'import json; print(json.dumps({"val_loss": 1.32}))\'',
        metric_name="val_loss",
        direction="min",
        require_improvement=True,
    )
    rep = run_metric_benchmark(worktree_path=repo, cfg=mcfg, baseline=1.40)
    assert rep.executed is True
    assert rep.passed is True
    assert rep.improved is True
    assert rep.value == 1.32

    ledger = ExperimentLedger(repo)
    ledger.record(task_id="task-exp1", title="Try cosine LR schedule", report=rep, outcome="KEPT")
    md = ledger.read_for_prompt()
    assert "task-exp1" in md
    assert "Try cosine LR schedule" in md
    assert "KEPT" in md


def test_profile_rubric_and_experiment_ledger_injected_into_prompts(tmp_path: Path) -> None:
    repo = tmp_path / "res_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", profile="ai-research", commands=["true"])
    cfg = load_config(repo)

    ledger = ExperimentLedger(repo)
    ledger.record(
        task_id="task-0",
        title="Weight decay 0.1 ablation",
        report=MetricEvalReport(
            enabled=True,
            executed=True,
            passed=False,
            metric_name="val_loss",
            direction="min",
            value=1.45,
            baseline=1.40,
            delta=0.05,
        ),
        outcome="DISCARDED",
    )

    captured_scout = ""
    MockHarness.clear_handlers()

    def scout_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        nonlocal captured_scout
        captured_scout = prompt
        return json.dumps({"tasks": []}), 0

    cfg.team.scout.model = "scout-research"
    MockHarness.register_handler("scout-research", scout_h)
    try:
        run_scout(
            harness=create_harness(cfg.team.scout),
            cfg=cfg,
            repo_path=repo,
            recent_git_log="",
            recent_tasks=[],
        )
    finally:
        MockHarness.clear_handlers()

    assert "ENGINEERING DISCIPLINE PROFILE (AI Research" in captured_scout
    assert "RECENT EXPERIMENT LEDGER" in captured_scout
    assert "Weight decay 0.1 ablation" in captured_scout

    jp = build_blind_judge_prompt(
        task=Task(id="task-k1", title="Fuse RMSNorm kernel", description="Optimize", acceptance_criteria=["allclose"]),
        diff_text="+@triton.jit",
        verification=VerificationReport(passed=True, summary="ok", diff_lines=10, files_changed=["rmsnorm.py"]),
        metric_eval=MetricEvalReport(
            enabled=True,
            executed=True,
            passed=True,
            metric_name="latency_ms",
            direction="min",
            value=0.38,
            baseline=0.45,
            delta=-0.07,
            improved=True,
            summary="Improved over baseline",
        ),
        profile_name="kernel",
    )
    assert "QUANTITATIVE METRIC & BENCHMARK EVALUATION" in jp
    assert "ADVERSARIAL KERNEL AUDIT" in jp
    assert "0.38" in jp
