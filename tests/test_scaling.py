"""Tests for parallel multi-worker execution, dual Blind Judge consensus, and `factory scale` CLI."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from rice_paddy.cli import main as cli_main
from rice_paddy.config import init_repo_config, load_config
from rice_paddy.harness import MockHarness
from rice_paddy.orchestrator import FactoryOrchestrator


def _make_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "mod_a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    (repo / "mod_b.py").write_text("def b():\n    return 2\n", encoding="utf-8")
    (repo / "test_mods.py").write_text(
        "from mod_a import a\nfrom mod_b import b\n\ndef test_ab():\n    assert a() == 1 and b() == 2\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)


def test_parallel_workers_and_dual_judge_consensus(tmp_path: Path) -> None:
    repo = tmp_path / "scale_repo"
    _make_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])

    # CLI scale preset sets parallel_workers=3, judge_reviewers=2, mode=scaled
    assert cli_main(["scale", "--preset", "turbo", "--repo", str(repo)]) == 0
    cfg = load_config(repo)
    assert cfg.team.parallel_workers == 3
    assert cfg.team.judge_reviewers == 2
    assert cfg.team.mode == "scaled"

    cfg.team.min_backlog = 0
    cfg.team.parallel_workers = 2
    cfg.team.judge_reviewers = 2
    cfg.team.implementer.model = "impl-par"
    cfg.team.judge.model = "j1"
    cfg.team.judge2.model = "j2"
    cfg.merge.strategy = "auto"

    orch = FactoryOrchestrator(repo, cfg)
    t1 = orch.db.enqueue_task(
        title="Enhance mod_a",
        description="Add a2 to mod_a.py",
        acceptance_criteria=["a2() returns 10"],
        scope_files=["mod_a.py"],
        priority=90,
        max_attempts=1,
    )
    t2 = orch.db.enqueue_task(
        title="Enhance mod_b",
        description="Add b2 to mod_b.py",
        acceptance_criteria=["b2() returns 20"],
        scope_files=["mod_b.py"],
        priority=85,
        max_attempts=1,
    )
    assert t1 and t2

    MockHarness.clear_handlers()

    def impl_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        if "mod_a" in prompt:
            (cwd / "mod_a.py").write_text("def a():\n    return 1\n\ndef a2():\n    return 10\n", encoding="utf-8")
        else:
            (cwd / "mod_b.py").write_text("def b():\n    return 2\n\ndef b2():\n    return 20\n", encoding="utf-8")
        return "Implemented", 0

    def j1_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        return json.dumps({"verdict": "APPROVE", "summary": "J1 approves", "issues": [], "confidence": 0.95}), 0

    def j2_h(prompt: str, sys_p: str, cwd: Path, ro: bool) -> tuple[str, int]:
        # J2 approves mod_a, but rejects/revises mod_b -> tests unanimous consensus gate!
        if "mod_b" in prompt:
            return json.dumps({"verdict": "REVISE", "summary": "J2 spotted issue in mod_b", "issues": ["Needs docstring"], "confidence": 0.9}), 0
        return json.dumps({"verdict": "APPROVE", "summary": "J2 approves", "issues": [], "confidence": 0.96}), 0

    MockHarness.register_handler("impl-par", impl_h)
    MockHarness.register_handler("j1", j1_h)
    MockHarness.register_handler("j2", j2_h)
    try:
        res = orch.run_once()
        assert res["action"] == "parallel_batch"
        assert res["workers"] == 2
        by_id = {r["task_id"]: r["action"] for r in res["results"]}
        # mod_a approved unanimously by both judges -> merged!
        assert by_id[t1.id] == "merged"
        # mod_b blocked by Reviewer 2 despite Reviewer 1 approving -> failed (max_attempts=1)!
        assert by_id[t2.id] == "failed"
        assert "def a2" in (repo / "mod_a.py").read_text(encoding="utf-8")
        assert "def b2" not in (repo / "mod_b.py").read_text(encoding="utf-8")
    finally:
        MockHarness.clear_handlers()
