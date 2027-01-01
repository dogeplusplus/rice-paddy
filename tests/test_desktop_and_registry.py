"""Tests for multi-repo switching, bulletproof new-repo setup, and macOS .app packaging."""

from __future__ import annotations

import json
import subprocess
import threading
import urllib.request
from pathlib import Path

from rice_paddy.config import config_path, db_path
from rice_paddy.dashboard import make_dashboard_server
from rice_paddy.db import FactoryDB
from rice_paddy.desktop import install_macos_app
from rice_paddy.git_ops import GitWorktreeManager
from rice_paddy.models import HarnessUsage
from rice_paddy.registry import (
    inspect_repo_candidate,
    load_registry,
    query_usage_timeseries,
    setup_repo_for_factory,
    unregister_repo,
)


def _http_json(url: str, *, method: str = "GET", body: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def test_brand_new_folder_setup_and_worktree_ready(tmp_path: Path) -> None:
    """Setting up a brand-new non-git folder must bootstrap git, HEAD, config, DB, skills, and worktrees cleanly."""
    reg_file = tmp_path / "registry.json"
    brand_new = tmp_path / "fresh-app"

    cand = inspect_repo_candidate(brand_new)
    assert cand["exists"] is False

    res = setup_repo_for_factory(
        brand_new,
        harness="mock",
        domain_goal="Build a clean fresh app.",
        create_dir=True,
        registry_file=reg_file,
    )
    assert res["ok"] is True
    assert res["git_initialized"] is True
    assert res["initial_commit_created"] is True
    assert config_path(brand_new).is_file()
    assert db_path(brand_new).is_file()
    assert (brand_new / ".rice-paddy" / "skills" / "design-principles" / "SKILL.md").is_file()
    assert (brand_new / ".rice-paddy" / "skills" / "project-goals" / "SKILL.md").is_file()

    # Confirm git worktree creation works immediately with ZERO errors!
    wt_mgr = GitWorktreeManager(brand_new, base_branch="main")
    wt = wt_mgr.create_worktree("task-smoke", 1)
    assert wt.worktree_path.is_dir()
    wt_mgr.cleanup_worktree(wt)

    # Confirm registry recorded and activated the repo
    reg = load_registry(reg_file)
    assert reg["active_repo"] == str(brand_new.resolve())
    assert len(reg["repos"]) == 1

    # Unregister cleans up cleanly without deleting files on disk
    unregister_repo(brand_new, registry_file=reg_file)
    assert load_registry(reg_file)["repos"] == []
    assert brand_new.is_dir()


def test_empty_git_repo_with_zero_commits_sets_up_cleanly(tmp_path: Path) -> None:
    """An empty `git init` repo with 0 commits must get an initial commit so worktrees never crash."""
    reg_file = tmp_path / "registry.json"
    empty_git = tmp_path / "empty-git"
    empty_git.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=empty_git, check=True)

    cand = inspect_repo_candidate(empty_git)
    assert cand["is_git"] is True
    assert cand["has_head"] is False

    res = setup_repo_for_factory(empty_git, harness="mock", registry_file=reg_file)
    assert res["ok"] is True
    assert res["git_initialized"] is False
    assert res["initial_commit_created"] is True
    assert inspect_repo_candidate(empty_git)["has_head"] is True


def test_dashboard_multi_repo_switching_api(tmp_path: Path, monkeypatch) -> None:
    reg_file = tmp_path / "registry.json"
    monkeypatch.setattr("rice_paddy.registry.REGISTRY_PATH", reg_file)

    repo_a = tmp_path / "repo-alpha"
    repo_b = tmp_path / "repo-beta"
    setup_repo_for_factory(repo_a, harness="mock", create_dir=True, registry_file=reg_file)

    srv = make_dashboard_server(repo_a, host="127.0.0.1", port=0, desktop_mode=True)
    port = int(srv.server_address[1])
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        base = f"http://127.0.0.1:{port}"
        st, payload = _http_json(f"{base}/api/status")
        assert st == 200
        assert payload["project"]["name"] == "repo-alpha"
        assert payload["uninitialized"] is False

        # Setup repo_b live via POST /api/repos/setup — automatically switches active repo!
        st2, setup_res = _http_json(
            f"{base}/api/repos/setup",
            method="POST",
            body={"path": str(repo_b), "harness": "mock", "create_dir": True},
        )
        assert st2 == 201
        assert setup_res["ok"] is True

        st3, payload_b = _http_json(f"{base}/api/status")
        assert st3 == 200
        assert payload_b["project"]["name"] == "repo-beta"

        # Switch back to repo_a via POST /api/repos/select
        st4, sel_res = _http_json(
            f"{base}/api/repos/select",
            method="POST",
            body={"path": str(repo_a)},
        )
        assert st4 == 200
        assert sel_res["ok"] is True
        _, payload_a2 = _http_json(f"{base}/api/status")
        assert payload_a2["project"]["name"] == "repo-alpha"

        # Switch harness across all roles at any time via POST /api/config/team { all_harness }
        st5, h_res = _http_json(
            f"{base}/api/config/team",
            method="POST",
            body={"all_harness": "claude"},
        )
        assert st5 == 200
        assert h_res["ok"] is True
        _, payload_h = _http_json(f"{base}/api/status")
        assert payload_h["project"]["harnesses"]["scout"] == "claude"
        assert payload_h["project"]["harnesses"]["implementer"] == "claude"
        assert payload_h["project"]["harnesses"]["judge"] == "claude"

        # Clicking Resume in desktop mode must actually start the managed daemon, and Pause must stop it!
        st_res, res_ctrl = _http_json(
            f"{base}/api/control", method="POST", body={"action": "resume"}
        )
        assert st_res == 200
        assert res_ctrl["daemon_running"] is True

        st_pau, pau_ctrl = _http_json(
            f"{base}/api/control", method="POST", body={"action": "pause"}
        )
        assert st_pau == 200
        assert pau_ctrl["daemon_running"] is False

        # Record usage across BOTH repos and verify Global vs Per-Project time-series API!
        FactoryDB(db_path(repo_a)).record_usage(
            task_id="t-a", role="implementer", harness="claude", model="m1",
            input_tokens=10_000, output_tokens=2_000, cached_tokens=3_000, cost_usd=0.12,
            estimated=False, duration_seconds=5.0, ok=True, rate_limited=False,
        )
        FactoryDB(db_path(repo_b)).record_usage(
            task_id="t-b", role="scout", harness="claude", model="m1",
            input_tokens=4_000, output_tokens=1_000, cached_tokens=500, cost_usd=0.04,
            estimated=False, duration_seconds=2.0, ok=True, rate_limited=False,
        )

        # Also isolate global timeseries test from host ~/github scan by passing explicit registry
        ts_global_direct = query_usage_timeseries(
            scope="global", range_key="7d", active_repo=repo_a, registry_file=reg_file
        )
        assert ts_global_direct["total_tokens"] >= 17_000
        assert len(ts_global_direct["points"]) == 7
        assert {s["key"] for s in ts_global_direct["series"]} >= {"repo-alpha", "repo-beta"}

        st_g, ts_global = _http_json(f"{base}/api/usage/timeseries?scope=global&range=7d")
        assert st_g == 200
        assert ts_global["total_tokens"] >= 17_000
        assert len(ts_global["points"]) == 7

        st_p, ts_proj = _http_json(f"{base}/api/usage/timeseries?scope=project&range=24h")
        assert st_p == 200
        assert ts_proj["total_tokens"] == 12_000
        assert len(ts_proj["points"]) == 24
        assert ts_proj["series"][0]["key"] == "implementer"
    finally:
        srv.daemon_pool.stop_all()
        srv.shutdown()
        srv.server_close()


def test_macos_app_bundle_installer(tmp_path: Path) -> None:
    res = install_macos_app(target_dir=tmp_path)
    assert res["ok"] is True
    app_bundle = Path(res["app_path"])
    assert app_bundle.name == "Rice Paddy.app"
    assert (app_bundle / "Contents" / "Info.plist").is_file()
    launcher = app_bundle / "Contents" / "MacOS" / "RicePaddy"
    assert launcher.is_file()
    assert "--extra desktop" in launcher.read_text(encoding="utf-8")
