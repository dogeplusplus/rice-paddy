"""Tests for CLI harness adapters (agy, pi, claude, codex, opencode) and JSON/JSONL parsing."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

from rice_paddy.config import RoleHarnessConfig
from rice_paddy.harness import (
    _extract_text_from_events,
    _parse_harness_events,
    create_harness,
    detect_rate_limit,
    extract_json_block,
)


def test_pi_harness_command_ephemeral_readonly_and_implementer(tmp_path: Path) -> None:
    h = create_harness(RoleHarnessConfig(harness="pi", model="anthropic/sonnet", thinking="medium"))
    cmd_ro = h.build_command(prompt="review diff", system_prompt="sys", cwd=tmp_path, read_only=True)
    assert cmd_ro[:6] == ["pi", "-p", "--mode", "json", "--no-session", "--no-extensions"]
    assert "--append-system-prompt" in cmd_ro and "sys" in cmd_ro
    assert "--model" in cmd_ro and "anthropic/sonnet" in cmd_ro
    assert "--thinking" in cmd_ro and "medium" in cmd_ro
    assert "--tools" in cmd_ro and "read,grep,find,ls" in cmd_ro
    assert "--no-mcp" in cmd_ro
    assert cmd_ro[-2:] == ["--", "review diff"]

    cmd_rw = h.build_command(prompt="edit code", system_prompt="sys", cwd=tmp_path, read_only=False)
    assert cmd_rw[:6] == ["pi", "-p", "--mode", "json", "--no-session", "--no-extensions"]
    assert "--tools" not in cmd_rw
    assert "--no-mcp" not in cmd_rw
    assert cmd_rw[-2:] == ["--", "edit code"]


def test_claude_harness_command_readonly_and_implementer(tmp_path: Path) -> None:
    claude = create_harness(RoleHarnessConfig(harness="claude", model="sonnet", thinking="high"))
    c_ro = claude.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=True)
    assert c_ro[:4] == ["claude", "-p", "--output-format", "json"]
    assert "--no-session-persistence" in c_ro
    assert "--disable-slash-commands" in c_ro
    assert "--append-system-prompt" in c_ro and "s" in c_ro
    assert "--model" in c_ro and "sonnet" in c_ro
    assert "--effort" in c_ro and "high" in c_ro
    assert "--restricted" in c_ro
    assert "--permission-mode" in c_ro and "plan" in c_ro
    assert "--permission-prompts" in c_ro and "none" in c_ro
    assert "--dangerously-skip-permissions" not in c_ro
    assert c_ro[-2:] == ["--", "p"]

    c_rw = claude.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=False)
    assert "--no-session-persistence" in c_rw
    assert "--dangerously-skip-permissions" in c_rw
    assert "--restricted" not in c_rw
    assert "--permission-mode" not in c_rw
    assert c_rw[-2:] == ["--", "p"]


def test_codex_harness_command_readonly_and_implementer(tmp_path: Path) -> None:
    codex = create_harness(RoleHarnessConfig(harness="codex", model="o3", thinking="high"))
    x_ro = codex.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=True)
    assert x_ro[:4] == ["codex", "exec", "--json", "--ephemeral"]
    assert "-C" in x_ro and str(tmp_path) in x_ro
    assert "-s" in x_ro and "read-only" in x_ro
    assert 'approval_policy="never"' in x_ro
    assert "-m" in x_ro and "o3" in x_ro
    assert 'model_reasoning_effort="high"' in x_ro
    assert "--full-auto" not in x_ro
    assert x_ro[-2] == "--"
    assert "s" in x_ro[-1] and "p" in x_ro[-1]

    x_rw = codex.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=False)
    assert x_rw[:4] == ["codex", "exec", "--json", "--ephemeral"]
    assert "-s" in x_rw and "workspace-write" in x_rw
    assert 'approval_policy="never"' in x_rw
    assert "--full-auto" not in x_rw


def test_opencode_harness_command_readonly_and_implementer(tmp_path: Path) -> None:
    oc = create_harness(
        RoleHarnessConfig(harness="opencode", model="anthropic/claude-sonnet", thinking="high")
    )
    o_ro = oc.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=True)
    assert o_ro[:5] == ["opencode", "run", "--format", "json", "--pure"]
    assert "--dir" in o_ro and str(tmp_path) in o_ro
    assert "--agent" in o_ro and "plan" in o_ro
    assert "--auto" not in o_ro
    assert "-m" in o_ro and "anthropic/claude-sonnet" in o_ro
    assert "--variant" in o_ro and "high" in o_ro
    assert "-c" not in o_ro and "--continue" not in o_ro and "-s" not in o_ro
    assert o_ro[-2] == "--"

    o_rw = oc.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=False)
    assert "--agent" in o_rw and "build" in o_rw
    assert "--auto" in o_rw


def test_agy_harness_command_readonly_and_implementer(tmp_path: Path) -> None:
    agy = create_harness(RoleHarnessConfig(harness="agy", model="Gemini Neon", thinking="medium"))
    a_ro = agy.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=True)
    assert a_ro[0] == "agy"
    assert "--output-format" in a_ro and "json" in a_ro
    assert "--disable-slash-commands" in a_ro
    assert "--mode" not in a_ro
    assert "--dangerously-skip-permissions" not in a_ro
    assert "--model" in a_ro and "Gemini Neon" in a_ro
    assert "--effort" in a_ro and "medium" in a_ro

    a_rw = agy.build_command(prompt="p", system_prompt="s", cwd=tmp_path, read_only=False)
    assert "accept-edits" in a_rw
    assert "--dangerously-skip-permissions" in a_rw


def test_agy_json_parsing_and_denied_actions() -> None:
    ok_out = json.dumps(
        {
            "response": '{"verdict": "APPROVE", "summary": "clean", "issues": [], "confidence": 0.9}',
            "usage": {"input_tokens": 1100, "output_tokens": 220, "cached_tokens": 330},
            "cost_usd": 0.011,
            "denied_actions": [],
        }
    )
    text, usage, parsed, err = _parse_harness_events(ok_out)
    assert parsed and err == ""
    assert usage.input_tokens == 1100
    assert usage.output_tokens == 220
    assert usage.cached_tokens == 330
    assert usage.cost_usd == pytest.approx(0.011)
    assert not usage.estimated
    assert extract_json_block(text)["verdict"] == "APPROVE"

    # Even when response text contains "issues": [], non-empty denied_actions must fail!
    denied_out = json.dumps(
        {
            "response": '{"issues": []}',
            "usage": {"input_tokens": 500, "output_tokens": 50},
            "denied_actions": [{"tool": "run_command", "reason": "headless"}],
        }
    )
    _, _, parsed2, err2 = _parse_harness_events(denied_out)
    assert parsed2
    assert "denied 1 action" in err2


def test_claude_json_parsing_and_denial_or_error() -> None:
    claude_out = json.dumps(
        {
            "type": "result",
            "subtype": "success",
            "is_error": False,
            "result": '{"verdict": "APPROVE", "summary": "ok", "issues": [], "confidence": 0.95}',
            "total_cost_usd": 0.042,
            "usage": {"input_tokens": 1200, "output_tokens": 300, "cache_read_input_tokens": 500},
            "permission_denials": [],
        }
    )
    text, usage, parsed = _extract_text_from_events(claude_out)
    assert parsed
    assert usage.input_tokens == 1200
    assert usage.output_tokens == 300
    assert usage.cached_tokens == 500
    assert usage.cost_usd == pytest.approx(0.042)
    assert not usage.estimated
    assert extract_json_block(text)["verdict"] == "APPROVE"

    denied_out = json.dumps(
        {
            "type": "result",
            "is_error": False,
            "result": "Could not run pytest",
            "permission_denials": [{"tool_name": "Bash", "tool_input": {"command": "pytest"}}],
        }
    )
    _, _, _, err = _parse_harness_events(denied_out)
    assert "Bash" in err

    err_out = json.dumps(
        {
            "type": "result",
            "is_error": True,
            "result": "Execution failed due to invalid tool call",
        }
    )
    _, _, _, err2 = _parse_harness_events(err_out)
    assert "Execution failed" in err2


def test_pi_jsonl_parsing_no_double_counting_and_error() -> None:
    assistant_msg = {
        "role": "assistant",
        "content": [{"type": "text", "text": "Done implementing."}],
        "usage": {
            "input": 900,
            "output": 250,
            "cacheRead": 120,
            "cost": {"total": 0.015},
        },
        "stopReason": "stop",
    }
    pi_out = "\n".join(
        [
            json.dumps({"type": "session", "id": "abc"}),
            json.dumps({"type": "message_start", "message": {"role": "assistant", "usage": {"input": 0, "output": 0}}}),
            json.dumps({"type": "message_end", "message": assistant_msg}),
            json.dumps({"type": "turn_end", "message": assistant_msg}),
            json.dumps({"type": "agent_end", "messages": [assistant_msg]}),
        ]
    )
    text, usage, parsed, err = _parse_harness_events(pi_out)
    assert parsed and err == ""
    assert "Done implementing." in text
    assert usage.input_tokens == 900
    assert usage.output_tokens == 250
    assert usage.cached_tokens == 120
    assert usage.cost_usd == pytest.approx(0.015)

    pi_err = json.dumps(
        {
            "type": "message_end",
            "message": {
                "role": "assistant",
                "content": [],
                "stopReason": "error",
                "errorMessage": "Provider stream aborted",
            },
        }
    )
    _, _, _, err2 = _parse_harness_events(pi_err)
    assert "Provider stream aborted" in err2


def test_codex_jsonl_parsing_and_turn_failed() -> None:
    codex_out = "\n".join(
        [
            json.dumps({"type": "thread.started", "thread_id": "thr_1"}),
            json.dumps({"type": "turn.started"}),
            json.dumps({"type": "item.completed", "item": {"id": "i1", "type": "reasoning", "text": "thinking..."}}),
            json.dumps({"type": "item.completed", "item": {"id": "i2", "type": "agent_message", "text": "All tests pass."}}),
            json.dumps(
                {
                    "type": "turn.completed",
                    "usage": {"input_tokens": 1500, "cached_input_tokens": 400, "output_tokens": 200},
                }
            ),
        ]
    )
    text, usage, parsed, err = _parse_harness_events(codex_out)
    assert parsed and err == ""
    assert text == "All tests pass."
    assert usage.input_tokens == 1500
    assert usage.cached_tokens == 400
    assert usage.output_tokens == 200
    assert not usage.estimated

    codex_fail = "\n".join(
        [
            json.dumps({"type": "turn.started"}),
            json.dumps({"type": "turn.failed", "error": {"message": "Sandbox denied network"}}),
        ]
    )
    _, _, _, err2 = _parse_harness_events(codex_fail)
    assert "Sandbox denied network" in err2


def test_opencode_jsonl_parsing_multistep_and_error() -> None:
    oc_out = "\n".join(
        [
            json.dumps({"type": "step_start", "sessionID": "ses_1", "part": {"type": "step-start"}}),
            json.dumps({"type": "text", "sessionID": "ses_1", "part": {"type": "text", "text": "Step 1 done."}}),
            json.dumps(
                {
                    "type": "step_finish",
                    "sessionID": "ses_1",
                    "part": {
                        "type": "step-finish",
                        "reason": "tool-calls",
                        "cost": 0.008,
                        "tokens": {"input": 800, "output": 150, "cache": {"read": 200, "write": 0}},
                    },
                }
            ),
            json.dumps({"type": "text", "sessionID": "ses_1", "part": {"type": "text", "text": "Step 2 done."}}),
            json.dumps(
                {
                    "type": "step_finish",
                    "sessionID": "ses_1",
                    "part": {
                        "type": "step-finish",
                        "reason": "stop",
                        "cost": 0.012,
                        "tokens": {"input": 1000, "output": 100, "cache": {"read": 300, "write": 0}},
                    },
                }
            ),
        ]
    )
    text, usage, parsed, err = _parse_harness_events(oc_out)
    assert parsed and err == ""
    assert "Step 1 done." in text and "Step 2 done." in text
    assert usage.input_tokens == 1800
    assert usage.output_tokens == 250
    assert usage.cached_tokens == 500
    assert usage.cost_usd == pytest.approx(0.020)
    assert not usage.estimated

    oc_err = json.dumps(
        {
            "type": "error",
            "sessionID": "ses_1",
            "error": {"name": "APIError", "data": {"message": "Permission denied for bash"}},
        }
    )
    _, _, _, err2 = _parse_harness_events(oc_err)
    assert "Permission denied for bash" in err2


def test_invoke_marks_permission_denial_as_not_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fake_run(*args: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        stdout = json.dumps(
            {
                "type": "result",
                "is_error": False,
                "result": '{"issues": []}',
                "permission_denials": [{"tool_name": "Bash"}],
                "usage": {"input_tokens": 100, "output_tokens": 20},
            }
        )
        return subprocess.CompletedProcess(args=args[0], returncode=0, stdout=stdout, stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)
    h = create_harness(RoleHarnessConfig(harness="claude"))
    res = h.invoke(prompt="run tests", system_prompt="sys", cwd=tmp_path, read_only=False)
    assert not res.ok
    assert "Bash" in res.raw_stderr


def test_rate_limit_detection() -> None:
    assert detect_rate_limit("", "Error: HTTP 429 Too Many Requests")
    assert detect_rate_limit("quota exceeded for rolling window", "")
    assert not detect_rate_limit("All 12 tests passed", "")
