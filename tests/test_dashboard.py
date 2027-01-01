"""Tests for the lightweight HTTP monitoring dashboard server."""

from __future__ import annotations

import json
import subprocess
import threading
import urllib.request
from pathlib import Path

from rice_paddy.config import init_repo_config
from rice_paddy.dashboard import make_dashboard_server


def test_dashboard_http_endpoints(tmp_path: Path) -> None:
    repo = tmp_path / "dash_repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    init_repo_config(repo, harness="mock", commands=["pytest -q"])

    server = make_dashboard_server(repo, host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"

        # 1. HTML dashboard & modular Kanban static assets serve cleanly
        with urllib.request.urlopen(f"{base}/") as resp:
            assert resp.status == 200
            html = resp.read().decode("utf-8")
            assert "Rice Paddy" in html
            assert 'id="pane-brief"' in html
            assert 'data-tab="brief"' in html

        with urllib.request.urlopen(f"{base}/static/kanban.css") as resp:
            assert resp.status == 200
            assert "text/css" in resp.headers.get("Content-Type", "")
            assert ".k-card" in resp.read().decode("utf-8")

        with urllib.request.urlopen(f"{base}/static/kanban.js") as resp:
            assert resp.status == 200
            assert "application/javascript" in resp.headers.get("Content-Type", "")
            js_body = resp.read().decode("utf-8")
            assert "renderKanbanCard" in js_body
            assert "renderKanbanEmpty" in js_body
            assert "renderTaskDetailBody" in js_body
            assert "renderTechLeadBrief" in js_body
            assert "renderBuildingInspector" in js_body
            assert "classifyTaskDiscipline" in js_body

        for asset_url, expected_ct in (
            ("/static/app.css", "text/css"),
            ("/static/app.js", "application/javascript"),
            ("/static/paddy3d.js", "application/javascript"),
        ):
            with urllib.request.urlopen(f"{base}{asset_url}") as resp:
                assert resp.status == 200
                assert expected_ct in resp.headers.get("Content-Type", "")

        # 2. Enqueue a task via POST /api/tasks
        req = urllib.request.Request(
            f"{base}/api/tasks",
            data=json.dumps({"title": "Add healthcheck", "priority": 85}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 201
            created = json.loads(resp.read().decode("utf-8"))
            task_id = created["task"]["id"]

        # 3. Status & task detail endpoints reflect live SQLite state
        with urllib.request.urlopen(f"{base}/api/status") as resp:
            status_data = json.loads(resp.read().decode("utf-8"))
            assert status_data["project"]["name"] == "dash_repo"
            assert status_data["state"]["task_counts"]["queued"] == 1

        with urllib.request.urlopen(f"{base}/api/tasks/{task_id}") as resp:
            detail = json.loads(resp.read().decode("utf-8"))
            assert detail["task"]["title"] == "Add healthcheck"

        # 4. Pause & resume via POST /api/control
        for action, expected in (("pause", "paused"), ("resume", "resumed")):
            ctrl_req = urllib.request.Request(
                f"{base}/api/control",
                data=json.dumps({"action": action}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(ctrl_req) as resp:
                assert json.loads(resp.read().decode("utf-8"))["action"] == expected

        # 5. Send back to Implementer with human feedback via POST /api/tasks/<id>/retry
        retry_req = urllib.request.Request(
            f"{base}/api/tasks/{task_id}/retry",
            data=json.dumps({"feedback": "Make buttons larger for low-vision users"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(retry_req) as resp:
            retry_data = json.loads(resp.read().decode("utf-8"))
            assert retry_data["ok"] is True
            assert retry_data["task"]["status"] == "queued"
            assert "Make buttons larger" in retry_data["task"]["last_error"]

        # 6. Anchored unit detail endpoints
        for role in ("scout", "implementer", "verifier", "judge"):
            with urllib.request.urlopen(f"{base}/api/unit/{role}") as resp:
                assert resp.status == 200
                ud = json.loads(resp.read().decode("utf-8"))
                assert ud["role"] == role

        # 7. Zero-LLM Tech Lead Brief endpoint (with milestones, velocity, hotspots, active_work, pitfalls, capabilities)
        from rice_paddy.memory import LearningsStore
        from rice_paddy.milestones import MilestoneStore

        MilestoneStore(repo).add(title="Ship user login flow", priority="P0")
        LearningsStore(repo).record("judge_catch", "Avoid unvalidated redirect URLs")
        (repo / "SPEC.md").write_text(
            "# Demo App\n\n- Provide fast real-time status monitoring\n- Keep zero external runtime dependencies\n",
            encoding="utf-8",
        )

        # 8. Procedural Countryside Village endpoint (real codebase modules, exports, imports, git commits)
        (repo / "src").mkdir(exist_ok=True)
        (repo / "tests").mkdir(exist_ok=True)
        (repo / "src" / "main.py").write_text(
            '"""Entry point orchestrating helper calls."""\n\nfrom .helper import run\n\ndef main():\n    return run()\n',
            encoding="utf-8",
        )
        (repo / "src" / "helper.py").write_text(
            '"""Core helper utilities."""\n\nclass Engine:\n    pass\n\ndef run():\n    return 42\n',
            encoding="utf-8",
        )
        (repo / "tests" / "test_helper.py").write_text(
            "def test_ok():\n    assert True\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "src/main.py", "src/helper.py", "tests/test_helper.py"], cwd=repo, check=True, capture_output=True)
        subprocess.run(
            ["git", "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "Add main and helper modules"],
            cwd=repo,
            check=True,
            capture_output=True,
        )

        with urllib.request.urlopen(f"{base}/api/brief") as resp:
            assert resp.status == 200
            brief = json.loads(resp.read().decode("utf-8"))
            assert brief["project"] == "dash_repo"
            assert brief["health"] in ("healthy", "throttled", "attention")
            assert brief["counts"]["queued"] == 1
            assert "judge" in brief and "telemetry" in brief
            assert isinstance(brief["shipped"], list)
            assert isinstance(brief["review_queue"], list)
            assert brief["milestones"]["p0_total"] == 1
            assert brief["milestones"]["p0_open"] == 1
            assert isinstance(brief["velocity"]["merged_24h"], int)
            assert "first_pass_rate" in brief["velocity"]
            assert "avg_run_seconds" in brief["velocity"]
            assert isinstance(brief["hotspots"], list) and len(brief["hotspots"]) >= 1
            assert any(h["path"] == "src/main.py" for h in brief["hotspots"])
            assert isinstance(brief["active_work"], list) and len(brief["active_work"]) == 1
            assert brief["active_work"][0]["title"] == "Add healthcheck"
            assert isinstance(brief["pitfalls"], list) and len(brief["pitfalls"]) == 1
            assert len(brief["capabilities"]["spec_goals"]) >= 1

        with urllib.request.urlopen(f"{base}/api/village") as resp:
            assert resp.status == 200
            village = json.loads(resp.read().decode("utf-8"))
            assert isinstance(village["buildings"], list)
            assert isinstance(village["roads"], list)
            assert village["total_loc"] > 0
            assert village["tested_modules"] == 1
            by_id = {b["id"]: b for b in village["buildings"]}
            main_b = by_id["src/main.py"]
            helper_b = by_id["src/helper.py"]
            assert main_b["archetype"] == "hall"
            assert "Entry point orchestrating helper calls" in main_b["summary"]
            assert any(e["name"] == "main" and e["kind"] == "fn" for e in main_b["exports"])
            assert "src/helper.py" in main_b["imports_from"]
            assert main_b["imported_by"] == []
            assert main_b["test_file"] == ""
            assert len(main_b["recent_commits"]) == 1
            assert main_b["commit_count"] == 1
            assert helper_b["has_tests"] is True
            assert helper_b["test_file"] == "tests/test_helper.py"
            assert "src/main.py" in helper_b["imported_by"]
            assert any(e["name"] == "Engine" and e["kind"] == "class" for e in helper_b["exports"])
            assert any(
                {r["from"], r["to"]} == {"src/main.py", "src/helper.py"}
                for r in village["roads"]
            )

        # 9. Stage agent harnesses & models in .factory/config.toml (GET + POST /api/config/team)
        with urllib.request.urlopen(f"{base}/api/config/team") as resp:
            assert resp.status == 200
            tcfg = json.loads(resp.read().decode("utf-8"))
            assert "scout" in tcfg["roles"] and "implementer" in tcfg["roles"]

        upd_req = urllib.request.Request(
            f"{base}/api/config/team",
            data=json.dumps(
                {
                    "roles": {
                        "implementer": {
                            "harness": "agy",
                            "model": "gemini-4-neon-medium",
                            "economy_model": "gemini-helium-medium",
                        },
                        "judge2": {
                            "harness": "agy",
                            "model": "claude-sonnet-5-5-medium",
                        },
                    },
                    "scaling": {
                        "parallel_workers": 3,
                        "judge_reviewers": 2,
                    },
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(upd_req) as resp:
            assert resp.status == 200
            assert json.loads(resp.read().decode("utf-8"))["ok"] is True

        with urllib.request.urlopen(f"{base}/api/config/team") as resp:
            tcfg2 = json.loads(resp.read().decode("utf-8"))
            assert tcfg2["roles"]["implementer"]["harness"] == "agy"
            assert tcfg2["roles"]["implementer"]["model"] == "gemini-4-neon-medium"
            assert tcfg2["roles"]["judge2"]["model"] == "claude-sonnet-5-5-medium"
            assert tcfg2["scaling"]["parallel_workers"] == 3
            assert tcfg2["scaling"]["judge_reviewers"] == 2
            assert tcfg2["scaling"]["mode"] == "scaled"
            assert "limits" in tcfg2

        # 9b. Update quota & diff limits via POST /api/config/team (including un-throttling)
        from rice_paddy.config import db_path as _db_path
        from rice_paddy.db import FactoryDB as _FactoryDB

        _FactoryDB(_db_path(repo)).set_kv("factory_state", "throttled")
        lim_req = urllib.request.Request(
            f"{base}/api/config/team",
            data=json.dumps(
                {
                    "limits": {
                        "max_tokens_per_window": 5_000_000,
                        "max_requests_per_window": 300,
                        "max_tokens_per_task": 1_000_000,
                        "window_hours": 6.0,
                        "max_usd_per_day": 100.0,
                        "soft_throttle_ratio": 0.85,
                        "max_diff_lines": 2000,
                        "max_files_changed": 30,
                    }
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(lim_req) as resp:
            assert resp.status == 200
            assert json.loads(resp.read().decode("utf-8"))["ok"] is True

        with urllib.request.urlopen(f"{base}/api/config/team") as resp:
            tcfg3 = json.loads(resp.read().decode("utf-8"))
            assert tcfg3["limits"]["max_tokens_per_window"] == 5_000_000
            assert tcfg3["limits"]["max_requests_per_window"] == 300
            assert tcfg3["limits"]["max_tokens_per_task"] == 1_000_000
            assert tcfg3["limits"]["window_hours"] == 6.0
            assert tcfg3["limits"]["max_usd_per_day"] == 100.0
            assert tcfg3["limits"]["max_diff_lines"] == 2000
            assert tcfg3["limits"]["max_files_changed"] == 30

        # 10. Clear Harvested hides merged cards from board while preserving lifetime merged count
        from rice_paddy.config import db_path
        from rice_paddy.db import FactoryDB

        db = FactoryDB(db_path(repo))
        db.mark_task_merged(task_id, "deadbeef")
        with urllib.request.urlopen(f"{base}/api/status") as resp:
            st_before = json.loads(resp.read().decode("utf-8"))
            assert any(t["id"] == task_id for t in st_before["tasks"])

        clr_req = urllib.request.Request(
            f"{base}/api/tasks/clear-harvested",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(clr_req) as resp:
            clr_data = json.loads(resp.read().decode("utf-8"))
            assert clr_data["ok"] is True
            assert clr_data["cleared"] == 1

        with urllib.request.urlopen(f"{base}/api/status") as resp:
            st_after = json.loads(resp.read().decode("utf-8"))
            assert not any(t["id"] == task_id for t in st_after["tasks"])
            assert st_after["state"]["task_counts"]["merged"] == 1
    finally:
        server.shutdown()
        server.server_close()
