"""End-to-end tests of the full autonomous factory cycle on a real git repository."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from rice_paddy.config import init_repo_config, load_config
from rice_paddy.harness import MockHarness
from rice_paddy.models import FactoryState, TaskStatus
from rice_paddy.orchestrator import FactoryOrchestrator


def _make_target_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "pyproject.toml").write_text('[project]\nname = "demo"\n[tool.pytest.ini_options]\n', encoding="utf-8")
    (repo / "mathlib.py").write_text("def multiply(a: int, b: int) -> int:\n    return a * b\n", encoding="utf-8")
    (repo / "test_mathlib.py").write_text(
        "from mathlib import multiply\n\ndef test_multiply():\n    assert multiply(3, 4) == 12\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial commit"], cwd=repo, check=True, capture_output=True)


def test_full_e2e_scout_implement_verify_blind_judge_and_anti_spiral(tmp_path: Path) -> None:
    repo = tmp_path / "demo_repo"
    _make_target_repo(repo)

    # 1. Onboard the repo with `init_repo_config`
    init_repo_config(
        repo,
        harness="mock",
        judge_harness="mock",
        domain_goal="Build a tiny reliable math library.",
        commands=["pytest -q"],
    )
    cfg = load_config(repo)
    cfg.team.scout.model = "scout"
    cfg.team.implementer.model = "impl"
    cfg.team.judge.model = "judge"
    cfg.team.max_attempts_per_task = 1
    cfg.team.max_consecutive_failures = 1

    orch = FactoryOrchestrator(repo, cfg)
    doc = orch.doctor()
    assert doc["ok"] is True
    assert orch.db.get_kv("baseline_test_count") == "1"

    captured_judge_prompts: list[str] = []
    secret_impl_thought = "SECRET_IMPLEMENTER_CHAIN_OF_THOUGHT_DO_NOT_LEAK"

    MockHarness.clear_handlers()

    def scout_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        assert read_only is True
        return (
            json.dumps(
                {
                    "tasks": [
                        {
                            "title": "Add safe_divide function with tests",
                            "description": "Add safe_divide(a, b) returning None on division by zero.",
                            "acceptance_criteria": [
                                "safe_divide(10, 2) == 5.0",
                                "safe_divide(10, 0) is None",
                            ],
                            "scope_files": ["mathlib.py", "test_mathlib.py"],
                            "priority": 90,
                        },
                        {
                            "title": "Break tests intentionally (anti-spiral test)",
                            "description": "Introduce a failing change to verify rollback.",
                            "acceptance_criteria": ["Must pass pytest"],
                            "scope_files": ["mathlib.py"],
                            "priority": 40,
                        },
                    ]
                }
            ),
            0,
        )

    def impl_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        assert read_only is False
        assert cwd != repo  # Must run inside isolated git worktree!
        if "safe_divide" in prompt:
            (cwd / "mathlib.py").write_text(
                "def multiply(a: int, b: int) -> int:\n    return a * b\n\n"
                "def safe_divide(a: float, b: float) -> float | None:\n"
                "    return None if b == 0 else a / b\n",
                encoding="utf-8",
            )
            (cwd / "test_mathlib.py").write_text(
                "from mathlib import multiply, safe_divide\n\n"
                "def test_multiply():\n    assert multiply(3, 4) == 12\n\n"
                "def test_safe_divide():\n    assert safe_divide(10, 2) == 5.0\n    assert safe_divide(10, 0) is None\n",
                encoding="utf-8",
            )
            return f"Implemented safe_divide. {secret_impl_thought}", 0
        else:
            # Hallucinated/broken edit
            (cwd / "mathlib.py").write_text(
                "def multiply(a: int, b: int) -> int:\n    return a + b  # BUG\n",
                encoding="utf-8",
            )
            return "Everything works great! (hallucinated)", 0

    def judge_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        assert read_only is True
        captured_judge_prompts.append(prompt)
        # Verify strict context isolation: implementer's reasoning must NEVER appear in Judge prompt
        assert secret_impl_thought not in prompt
        assert "=== RAW GIT DIFF ===" in prompt
        assert "=== DETERMINISTIC VERIFICATION ===" in prompt
        return (
            json.dumps(
                {
                    "verdict": "APPROVE",
                    "summary": "Clean implementation with passing tests.",
                    "issues": [],
                    "confidence": 0.96,
                }
            ),
            0,
        )

    MockHarness.register_handler("scout", scout_handler)
    MockHarness.register_handler("impl", impl_handler)
    MockHarness.register_handler("judge", judge_handler)

    try:
        # Cycle 1: Scout populates backlog -> Implementer adds safe_divide -> Verifier passes -> Blind Judge approves -> Merged!
        res1 = orch.run_once()
        assert res1["action"] == "merged"
        assert len(captured_judge_prompts) == 1
        assert "def safe_divide" in (repo / "mathlib.py").read_text(encoding="utf-8")
        # Monotonic test ratchet advanced from 1 to 2!
        assert orch.db.get_kv("baseline_test_count") == "2"

        # Cycle 2: Broken task fails deterministic verification -> rolled back -> main untouched -> circuit breaker trips!
        res2 = orch.run_once()
        assert res2["action"] == TaskStatus.FAILED.value
        # Main repo still has the working multiply implementation (a * b)
        assert "return a * b" in (repo / "mathlib.py").read_text(encoding="utf-8")
        assert orch.db.get_kv("factory_state") == FactoryState.CIRCUIT_OPEN.value

        # Cycle 3: Factory refuses to run while circuit breaker is open
        res3 = orch.run_once()
        assert res3["action"] == "circuit_open"
    finally:
        MockHarness.clear_handlers()
