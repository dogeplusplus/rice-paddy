"""Behavioral tests for pluggable shell backlog adapters and Scout integration."""

from __future__ import annotations

import json
from pathlib import Path
import stat
import subprocess
import sys

from rice_paddy.adapters import (
    ExternalBacklogItem,
    discover_adapter,
    notify_backlog_done,
    run_backlog_sync,
)
from rice_paddy.config import init_repo_config, load_config
from rice_paddy.harness import MockHarness
from rice_paddy.roles import collect_repo_health_signals, run_scout


def _make_executable(path: Path) -> None:
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _make_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "app.py").write_text("def greet() -> str:\n    return 'hi'\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=repo, check=True, capture_output=True)


def test_discover_adapter_order_permissions_legacy_and_traversal(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()

    # Absent adapter returns None and sync returns []
    assert discover_adapter(repo, "backlog-sync") is None
    assert run_backlog_sync(repo) == []

    # Path traversal names are rejected
    outside = tmp_path / "outside.sh"
    outside.write_text("#!/bin/sh\necho '[]'\n", encoding="utf-8")
    _make_executable(outside)
    assert discover_adapter(repo, "../outside.sh") is None
    assert discover_adapter(repo, "../../outside") is None
    assert discover_adapter(repo, "sub/backlog-sync") is None

    # Symlink escaping the adapters directory is rejected
    rp_adapters = repo / ".rice-paddy" / "adapters"
    rp_adapters.mkdir(parents=True)
    escaped_link = rp_adapters / "backlog-sync"
    escaped_link.symlink_to(outside)
    assert discover_adapter(repo, "backlog-sync") is None
    escaped_link.unlink()

    # Legacy `.factory/adapters/backlog-sync.py` is discovered when `.rice-paddy` has none
    legacy_adapters = repo / ".factory" / "adapters"
    legacy_adapters.mkdir(parents=True)
    legacy_py = legacy_adapters / "backlog-sync.py"
    legacy_py.write_text("print('[]')\n", encoding="utf-8")
    assert discover_adapter(repo, "backlog-sync") == legacy_py.resolve()

    # Non-executable extensionless file in `.rice-paddy/adapters` is ignored
    non_exec = rp_adapters / "backlog-sync"
    non_exec.write_text("#!/bin/sh\necho '[]'\n", encoding="utf-8")
    assert discover_adapter(repo, "backlog-sync") == legacy_py.resolve()

    # `.rice-paddy/adapters/backlog-sync.py` takes precedence over `.factory/adapters`
    rp_py = rp_adapters / "backlog-sync.py"
    rp_py.write_text("print('[]')\n", encoding="utf-8")
    assert discover_adapter(repo, "backlog-sync") == rp_py.resolve()

    # `.sh` takes precedence over `.py`
    rp_sh = rp_adapters / "backlog-sync.sh"
    rp_sh.write_text("echo '[]'\n", encoding="utf-8")
    assert discover_adapter(repo, "backlog-sync") == rp_sh.resolve()

    # Executable extensionless `backlog-sync` takes highest precedence
    _make_executable(non_exec)
    assert discover_adapter(repo, "backlog-sync") == non_exec.resolve()


def test_run_backlog_sync_parses_list_and_wrapped_items_clamps_priority_and_env(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "sync_repo"
    repo.mkdir()
    adapters_dir = repo / ".rice-paddy" / "adapters"
    adapters_dir.mkdir(parents=True)

    # 1. Executable extensionless script outputting a raw JSON list and verifying RICE_PADDY_REPO + cwd
    exec_adapter = adapters_dir / "backlog-sync"
    exec_adapter.write_text(
        f"#!{sys.executable}\n"
        "import json, os\n"
        "items = [\n"
        "    {\n"
        "        'external_id': 'LIN-101',\n"
        "        'title': 'Fix OAuth refresh race',\n"
        "        'description': 'Concurrent refreshes invalidate tokens.',\n"
        "        'priority': 250,\n"
        "        'labels': ['bug', 'P0'],\n"
        "        'scope_files': ['src/auth.py'],\n"
        "        'acceptance_criteria': ['refresh is serialized'],\n"
        "        'url': 'https://linear.app/team/LIN-101',\n"
        "        'auto_enqueue': True,\n"
        "    },\n"
        "    {\n"
        "        'external_id': 'LIN-102',\n"
        "        'title': 'Low priority cleanup',\n"
        "        'priority': -10,\n"
        "        'labels': 'chore',\n"
        "    },\n"
        "    {\n"
        "        'external_id': 'LIN-EMPTY',\n"
        "        'title': '   ',\n"
        "    },\n"
        "    {\n"
        "        'external_id': 'LIN-ENV',\n"
        "        'title': os.environ.get('RICE_PADDY_REPO', ''),\n"
        "        'description': os.getcwd(),\n"
        "    },\n"
        "]\n"
        "print(json.dumps(items))\n",
        encoding="utf-8",
    )
    _make_executable(exec_adapter)

    items = run_backlog_sync(repo, limit=10)
    assert len(items) == 3
    assert items[0] == ExternalBacklogItem(
        external_id="LIN-101",
        title="Fix OAuth refresh race",
        description="Concurrent refreshes invalidate tokens.",
        priority=100,
        labels=["bug", "P0"],
        scope_files=["src/auth.py"],
        acceptance_criteria=["refresh is serialized"],
        url="https://linear.app/team/LIN-101",
        auto_enqueue=True,
    )
    assert items[1].external_id == "LIN-102"
    assert items[1].priority == 1
    assert items[1].labels == ["chore"]
    assert items[1].auto_enqueue is False
    assert items[2].title == str(repo.resolve())
    assert Path(items[2].description).resolve() == repo.resolve()

    # Limit caps returned items
    assert len(run_backlog_sync(repo, limit=2)) == 2

    # 2. `.py` script (without +x) outputting {"items": [...]}
    exec_adapter.unlink()
    py_adapter = adapters_dir / "backlog-sync.py"
    py_adapter.write_text(
        "import json\n"
        "print(json.dumps({'items': [\n"
        "    {'external_id': 'JIRA-7', 'title': 'Export CSV reports', 'auto_enqueue': True}\n"
        "]}))\n",
        encoding="utf-8",
    )
    wrapped_items = run_backlog_sync(repo)
    assert len(wrapped_items) == 1
    assert wrapped_items[0].external_id == "JIRA-7"
    assert wrapped_items[0].title == "Export CSV reports"
    assert wrapped_items[0].priority == 80
    assert wrapped_items[0].auto_enqueue is True

    # 3. Non-executable `.sh` script runs via `sh`
    py_adapter.unlink()
    sh_adapter = adapters_dir / "backlog-sync.sh"
    sh_adapter.write_text(
        'printf \'[{"external_id":"SH-1","title":"Shell adapter item"}]\'\n',
        encoding="utf-8",
    )
    sh_items = run_backlog_sync(repo)
    assert len(sh_items) == 1
    assert sh_items[0].external_id == "SH-1"
    assert sh_items[0].title == "Shell adapter item"


def test_run_backlog_sync_fails_safely_on_error_timeout_and_bad_json(tmp_path: Path) -> None:
    repo = tmp_path / "fail_repo"
    repo.mkdir()
    adapters_dir = repo / ".rice-paddy" / "adapters"
    adapters_dir.mkdir(parents=True)
    adapter = adapters_dir / "backlog-sync.py"

    # Non-zero exit code
    adapter.write_text("import sys\nprint('[{\"title\": \"ignored\"}]')\nsys.exit(2)\n", encoding="utf-8")
    assert run_backlog_sync(repo) == []

    # Malformed JSON
    adapter.write_text("print('{not valid json')\n", encoding="utf-8")
    assert run_backlog_sync(repo) == []

    # Timeout
    adapter.write_text("import time\ntime.sleep(5)\nprint('[]')\n", encoding="utf-8")
    assert run_backlog_sync(repo, timeout_seconds=0.1) == []

    # OSError from invalid shebang on executable extensionless adapter
    adapter.unlink()
    bad_exec = adapters_dir / "backlog-sync"
    bad_exec.write_text("#!/nonexistent/interpreter/path\n", encoding="utf-8")
    _make_executable(bad_exec)
    assert run_backlog_sync(repo) == []


def test_notify_backlog_done_delivers_stdin_payload_and_handles_failures(tmp_path: Path) -> None:
    repo = tmp_path / "done_repo"
    repo.mkdir()

    # Missing adapter returns False
    assert notify_backlog_done(repo, task_id="task-1", title="Ship feature") is False

    adapters_dir = repo / ".rice-paddy" / "adapters"
    adapters_dir.mkdir(parents=True)
    recorded_file = tmp_path / "received.json"

    done_script = adapters_dir / "backlog-done"
    done_script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "payload = json.loads(sys.stdin.read())\n"
        "payload['_env_repo'] = os.environ.get('RICE_PADDY_REPO', '')\n"
        f"Path({str(recorded_file)!r}).write_text(json.dumps(payload), encoding='utf-8')\n",
        encoding="utf-8",
    )
    _make_executable(done_script)

    ok = notify_backlog_done(
        repo,
        task_id="task-abc123",
        title="Fix OAuth refresh race",
        external_id="LIN-101",
        commit_sha="deadbeef",
        review_ref="https://github.com/org/repo/pull/9",
    )
    assert ok is True
    received = json.loads(recorded_file.read_text(encoding="utf-8"))
    assert received == {
        "task_id": "task-abc123",
        "title": "Fix OAuth refresh race",
        "external_id": "LIN-101",
        "commit_sha": "deadbeef",
        "review_ref": "https://github.com/org/repo/pull/9",
        "_env_repo": str(repo.resolve()),
    }

    # Non-zero exit returns False without raising
    done_script.write_text(f"#!{sys.executable}\nimport sys\nsys.exit(1)\n", encoding="utf-8")
    _make_executable(done_script)
    assert notify_backlog_done(repo, task_id="task-fail", title="Fail cleanly") is False

    # Timeout returns False without raising
    done_script.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(5)\n", encoding="utf-8")
    _make_executable(done_script)
    assert (
        notify_backlog_done(repo, task_id="task-slow", title="Timeout cleanly", timeout_seconds=0.1)
        is False
    )


def test_external_backlog_items_wired_into_repo_health_signals_and_scout_prompt(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "scout_adapter_repo"
    _make_git_repo(repo)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.scout.model = "scout-ext-adapter"

    adapters_dir = repo / ".rice-paddy" / "adapters"
    adapters_dir.mkdir(parents=True, exist_ok=True)
    sync_script = adapters_dir / "backlog-sync.py"
    sync_script.write_text(
        "import json\n"
        "print(json.dumps({'items': [\n"
        "    {\n"
        "        'external_id': 'ENG-404',\n"
        "        'title': 'Add retry backoff to webhook dispatcher',\n"
        "        'description': 'Failed webhook deliveries drop immediately without retry.',\n"
        "        'priority': 95,\n"
        "        'labels': ['reliability', 'P0'],\n"
        "        'url': 'https://tracker.local/ENG-404',\n"
        "    }\n"
        "]}))\n",
        encoding="utf-8",
    )

    signals = collect_repo_health_signals(repo, recent_tasks=[])
    assert len(signals.external_backlog_items) == 1
    assert signals.external_backlog_items[0].external_id == "ENG-404"
    assert signals.external_backlog_items[0].priority == 95

    captured_prompts: list[str] = []
    MockHarness.clear_handlers()

    def scout_handler(prompt: str, sys_prompt: str, cwd: Path, read_only: bool) -> tuple[str, int]:
        captured_prompts.append(prompt)
        return (
            json.dumps(
                {
                    "status": "tasks_found",
                    "reason": "Prioritized ENG-404 from external tracker.",
                    "tasks": [
                        {
                            "title": "Add retry backoff to webhook dispatcher",
                            "task_kind": "feature",
                            "description": "Implement exponential backoff for ENG-404.",
                            "acceptance_criteria": ["retries failed deliveries with backoff"],
                            "scope_files": ["app.py"],
                            "priority": 95,
                        }
                    ],
                }
            ),
            0,
        )

    MockHarness.register_handler("scout-ext-adapter", scout_handler)
    try:
        proposals, res = run_scout(
            harness=MockHarness(cfg.team.scout),
            cfg=cfg,
            repo_path=repo,
            recent_git_log="initial",
            recent_tasks=[],
        )
        assert res.ok
        assert len(proposals) == 1
        assert len(captured_prompts) == 1
        sp = captured_prompts[0]
        assert "EXTERNAL BACKLOG ITEMS" in sp
        assert "[ENG-404] Add retry backoff to webhook dispatcher (reliability, P0) [P95]" in sp
        assert "https://tracker.local/ENG-404" in sp
        assert "Failed webhook deliveries drop immediately without retry." in sp
    finally:
        MockHarness.clear_handlers()


def test_orchestrator_auto_enqueues_adapter_item_and_notifies_backlog_done_on_merge(
    tmp_path: Path,
) -> None:
    from rice_paddy.orchestrator import FactoryOrchestrator

    repo = tmp_path / "orch_adapter_e2e"
    _make_git_repo(repo)
    (repo / "test_app.py").write_text(
        "from app import greet\n\ndef test_greet():\n    assert greet() == 'hello'\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "test_app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add test_app"], cwd=repo, check=True, capture_output=True)

    init_repo_config(repo, harness="mock", judge_harness="mock", commands=["pytest -q"])
    cfg = load_config(repo)
    cfg.team.min_backlog = 0
    cfg.team.implementer.model = "impl-ext-e2e"
    cfg.team.judge.model = "judge-ext-e2e"
    cfg.merge.strategy = "auto"

    adapters_dir = repo / ".rice-paddy" / "adapters"
    adapters_dir.mkdir(parents=True, exist_ok=True)
    (adapters_dir / "backlog-sync.py").write_text(
        "import json\n"
        "print(json.dumps([{\n"
        "    'external_id': 'LIN-777',\n"
        "    'title': 'Add double helper to app',\n"
        "    'description': 'Add double(x) helper and test it.',\n"
        "    'priority': 92,\n"
        "    'scope_files': ['app.py', 'test_app.py'],\n"
        "    'acceptance_criteria': ['double(4) == 8'],\n"
        "    'auto_enqueue': True,\n"
        "}]))\n",
        encoding="utf-8",
    )
    done_log = tmp_path / "done_payload.json"
    (adapters_dir / "backlog-done.py").write_text(
        "import json, sys\n"
        "from pathlib import Path\n"
        f"Path({str(done_log)!r}).write_text(sys.stdin.read(), encoding='utf-8')\n",
        encoding="utf-8",
    )

    MockHarness.clear_handlers()

    def impl_fn(prompt: str, sys_prompt: str, cwd: Path, ro: bool) -> tuple[str, int]:
        (cwd / "app.py").write_text(
            "def greet() -> str:\n    return 'hello'\n\ndef double(x: int) -> int:\n    return x * 2\n",
            encoding="utf-8",
        )
        (cwd / "test_app.py").write_text(
            "from app import greet, double\n\n"
            "def test_greet():\n    assert greet() == 'hello'\n\n"
            "def test_double():\n    assert double(4) == 8\n",
            encoding="utf-8",
        )
        return "added double", 0

    def judge_fn(prompt: str, sys_prompt: str, cwd: Path, ro: bool) -> tuple[str, int]:
        return '{"verdict": "APPROVE", "summary": "LGTM", "issues": [], "confidence": 0.98}', 0

    MockHarness.register_handler("impl-ext-e2e", impl_fn)
    MockHarness.register_handler("judge-ext-e2e", judge_fn)
    try:
        orch = FactoryOrchestrator(repo, cfg)
        res = orch.run_once()
        assert res["action"] == "merged"
        assert orch.merge_queue.is_closed is True
        assert done_log.is_file()
        payload = json.loads(done_log.read_text(encoding="utf-8"))
        assert payload["external_id"] == "LIN-777"
        assert payload["task_id"] == res["task_id"]
        assert payload["commit_sha"] == res["commit"]
    finally:
        MockHarness.clear_handlers()


def test_discover_adapter_rejects_symlinked_adapters_directory_escaping_repo(
    tmp_path: Path,
) -> None:
    outside = tmp_path / "outside_adapters"
    outside.mkdir()
    outside_script = outside / "backlog-sync.py"
    outside_script.write_text("print('[]')\n", encoding="utf-8")

    repo = tmp_path / "symlink_dir_repo"
    repo.mkdir()
    (repo / ".rice-paddy").mkdir()
    (repo / ".rice-paddy" / "adapters").symlink_to(outside)

    assert discover_adapter(repo, "backlog-sync") is None
    assert run_backlog_sync(repo) == []
