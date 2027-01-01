"""Pluggable CLI harness adapters (pi, claude, codex, opencode, mock).

Every adapter runs in non-interactive, ephemeral mode (no shared session state)
so roles—especially the Blind Judge—cannot leak context across invocations.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import threading
import time
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Callable

from .config import RoleHarnessConfig
from .models import HarnessResult, HarnessUsage
from .sandbox import wrap_command_with_sandbox

RATE_LIMIT_PATTERNS = (
    "rate limit",
    "rate_limit",
    "too many requests",
    "http 429",
    "status 429",
    "quota exceeded",
    "usage limit",
    "overloaded_error",
    "credit balance is too low",
)


def detect_rate_limit(stdout: str, stderr: str) -> bool:
    haystack = f"{stdout}\n{stderr}".lower()
    return any(pat in haystack for pat in RATE_LIMIT_PATTERNS)


def _estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4) if text else 0


def _accumulate_usage_dict(usage: dict[str, Any], acc: dict[str, float]) -> None:
    """Extract token and cost counters from a usage/tokens dictionary."""
    for k in ("input_tokens", "prompt_tokens", "input"):
        if isinstance(usage.get(k), (int, float)):
            acc["input"] += float(usage[k])
            acc["found"] = 1
            break
    for k in ("output_tokens", "completion_tokens", "output"):
        if isinstance(usage.get(k), (int, float)):
            acc["output"] += float(usage[k])
            acc["found"] = 1
            break
    for k in (
        "cache_read_input_tokens",
        "cached_input_tokens",
        "cached_tokens",
        "cache_read_tokens",
        "cacheRead",
    ):
        if isinstance(usage.get(k), (int, float)):
            acc["cached"] += float(usage[k])
            break
    cache = usage.get("cache")
    if isinstance(cache, dict) and isinstance(cache.get("read"), (int, float)):
        acc["cached"] += float(cache["read"])
    if isinstance(usage.get("cost"), dict) and isinstance(
        usage["cost"].get("total"), (int, float)
    ):
        acc["cost"] += float(usage["cost"]["total"])


def _extract_usage_from_obj(obj: Any, acc: dict[str, float]) -> None:
    """Recursively scan JSON/JSONL event objects for token/cost telemetry."""
    if isinstance(obj, dict):
        usage = obj.get("usage")
        if isinstance(usage, dict):
            _accumulate_usage_dict(usage, acc)
        for cost_key in ("total_cost_usd", "cost_usd", "cost"):
            if isinstance(obj.get(cost_key), (int, float)):
                acc["cost"] = max(acc["cost"], float(obj[cost_key]))
        for k, v in obj.items():
            if k == "usage":
                continue
            if isinstance(v, (dict, list)):
                _extract_usage_from_obj(v, acc)
    elif isinstance(obj, list):
        for item in obj:
            _extract_usage_from_obj(item, acc)


def _extract_error_message(ev: dict[str, Any]) -> str:
    """Extract a human-readable error message from a JSON/JSONL error event."""
    err = ev.get("error")
    if isinstance(err, dict):
        data = err.get("data")
        if isinstance(data, dict) and isinstance(data.get("message"), str) and data["message"]:
            return data["message"]
        if isinstance(err.get("message"), str) and err["message"]:
            return err["message"]
        if isinstance(err.get("name"), str) and err["name"]:
            return err["name"]
    elif isinstance(err, str) and err:
        return err
    if isinstance(ev.get("message"), str) and ev["message"]:
        return ev["message"]
    return "Harness reported an execution error."


def _process_harness_event(
    ev: dict[str, Any],
    acc: dict[str, float],
    text_chunks: list[str],
    errors: list[str],
) -> None:
    """Process a single JSON document or JSONL event from any supported CLI harness."""
    ev_type = str(ev.get("type", ""))

    # Usage extraction — avoid double-counting Pi's turn_end/agent_end summaries
    # and handle OpenCode's step_finish part.tokens + additive part.cost.
    if ev_type == "step_finish" and isinstance(ev.get("part"), dict):
        part = ev["part"]
        if isinstance(part.get("tokens"), dict):
            _accumulate_usage_dict(part["tokens"], acc)
        if isinstance(part.get("cost"), (int, float)):
            acc["cost"] += float(part["cost"])
    elif ev_type not in ("turn_end", "agent_end", "message_start", "message_update"):
        _extract_usage_from_obj(ev, acc)

    # Text and error extraction across agy / claude / pi / codex / opencode
    if ev_type == "message_end":
        msg = ev.get("message", {})
        if isinstance(msg, dict):
            if msg.get("role") == "assistant":
                for block in msg.get("content", []) or []:
                    if isinstance(block, dict) and block.get("type") == "text":
                        text_chunks.append(str(block.get("text", "")))
            if msg.get("stopReason") == "error":
                errors.append(
                    str(msg.get("errorMessage") or "Pi harness ended with stopReason=error.")
                )
    elif ev_type == "item.completed":
        item = ev.get("item", {})
        if isinstance(item, dict) and item.get("type") in ("agent_message", "message"):
            if isinstance(item.get("text"), str):
                text_chunks.append(item["text"])
    elif ev_type == "text" and isinstance(ev.get("part"), dict):
        t = ev["part"].get("text")
        if isinstance(t, str):
            text_chunks.append(t)
    elif ev_type in ("turn.failed", "error"):
        errors.append(_extract_error_message(ev))
    else:
        if isinstance(ev.get("response"), str):
            text_chunks.append(ev["response"])
        elif isinstance(ev.get("result"), str):
            text_chunks.append(ev["result"])
        elif isinstance(ev.get("text"), str):
            text_chunks.append(ev["text"])
        elif isinstance(ev.get("message"), dict):
            content = ev["message"].get("content", "")
            if isinstance(content, str):
                text_chunks.append(content)

    # Structured permission denial / error detection (agy & claude)
    denied_actions = ev.get("denied_actions")
    if isinstance(denied_actions, list) and len(denied_actions) > 0:
        errors.append(f"Harness denied {len(denied_actions)} action(s) in headless mode.")
    perm_denials = ev.get("permission_denials")
    if isinstance(perm_denials, list) and len(perm_denials) > 0:
        tools = [str(d.get("tool_name", "tool")) for d in perm_denials if isinstance(d, dict)]
        errors.append(f"Harness denied permission for: {', '.join(tools) or 'tool action'}.")
    if ev.get("is_error") is True:
        errors.append(
            str(ev.get("result") or ev.get("error") or "Harness reported is_error=true.")
        )


def _parse_harness_events(raw_stdout: str) -> tuple[str, HarnessUsage, bool, str]:
    """Parse JSON or JSONL output from CLI harnesses into text, usage, parsed flag, and error."""
    stripped = raw_stdout.strip()
    if not stripped:
        return "", HarnessUsage(estimated=True), False, ""

    acc: dict[str, float] = {"input": 0.0, "output": 0.0, "cached": 0.0, "cost": 0.0, "found": 0.0}
    text_chunks: list[str] = []
    errors: list[str] = []
    parsed_any = False

    # Try single JSON document first (also handles single-line JSONL error/event outputs)
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            doc = json.loads(stripped)
            if isinstance(doc, dict):
                parsed_any = True
                _process_harness_event(doc, acc, text_chunks, errors)
        except json.JSONDecodeError:
            pass

    if not parsed_any:
        # Try JSONL (pi --mode json, codex exec --json, opencode run --format json)
        for line in stripped.splitlines():
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue
            parsed_any = True
            _process_harness_event(ev, acc, text_chunks, errors)

    final_text = "\n".join(c for c in text_chunks if c).strip() or stripped
    usage = HarnessUsage(
        input_tokens=int(acc["input"]),
        output_tokens=int(acc["output"]),
        cached_tokens=int(acc["cached"]),
        cost_usd=float(acc["cost"]),
        estimated=not bool(acc["found"]),
    )
    error_reason = "; ".join(e for e in errors if e)
    return final_text, usage, parsed_any, error_reason


def _extract_text_from_events(raw_stdout: str) -> tuple[str, HarnessUsage, bool]:
    """Parse JSON or JSONL output from CLI harnesses into final assistant text + usage."""
    final_text, usage, parsed_any, _ = _parse_harness_events(raw_stdout)
    return final_text, usage, parsed_any


class HarnessAdapter(ABC):
    name: str

    def __init__(
        self,
        cfg: RoleHarnessConfig,
        *,
        cancel_event: threading.Event | None = None,
    ) -> None:
        self.cfg = cfg
        self.cancel_event = cancel_event

    @abstractmethod
    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        """Build the exact non-interactive, ephemeral CLI command."""

    def invoke(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
        sandbox_enabled: bool = False,
        sandbox_allow_network: bool = True,
        git_dir: Path | None = None,
    ) -> HarnessResult:
        cmd = self.build_command(
            prompt=prompt,
            system_prompt=system_prompt,
            cwd=cwd,
            read_only=read_only,
        )
        if sandbox_enabled and not read_only:
            cmd = wrap_command_with_sandbox(
                cmd,
                worktree_path=cwd,
                enabled=True,
                allow_network=sandbox_allow_network,
                git_dir=git_dir,
            )
        t0 = time.monotonic()
        if self.cancel_event is not None and self.cancel_event.is_set():
            return HarnessResult(
                ok=False,
                exit_code=-15,
                text="",
                raw_stdout="",
                raw_stderr="Interrupted by pause/stop",
                duration_seconds=0.0,
                usage=HarnessUsage(estimated=True),
                rate_limited=False,
                command=cmd,
            )

        if self.cancel_event is None:
            try:
                proc = subprocess.run(
                    cmd,
                    cwd=cwd,
                    capture_output=True,
                    text=True,
                    timeout=self.cfg.timeout_seconds,
                    check=False,
                )
                duration = time.monotonic() - t0
                raw_stdout = proc.stdout or ""
                raw_stderr = proc.stderr or ""
                exit_code = proc.returncode
            except subprocess.TimeoutExpired as exc:
                duration = time.monotonic() - t0
                if isinstance(exc.stdout, bytes):
                    raw_stdout = exc.stdout.decode("utf-8", errors="ignore")
                elif isinstance(exc.stdout, str):
                    raw_stdout = exc.stdout
                else:
                    raw_stdout = ""
                if isinstance(exc.stderr, bytes):
                    err_tail = exc.stderr.decode("utf-8", errors="ignore").strip()
                elif isinstance(exc.stderr, str):
                    err_tail = exc.stderr.strip()
                else:
                    err_tail = ""
                raw_stderr = f"Harness timed out after {self.cfg.timeout_seconds}s" + (
                    f"\n{err_tail[-400:]}" if err_tail else ""
                )
                exit_code = 124
        else:
            raw_stdout, raw_stderr, exit_code = self._run_cancellable(cmd, cwd, t0)
            duration = time.monotonic() - t0

        text, usage, _, event_error = _parse_harness_events(raw_stdout)
        if usage.estimated:
            usage.input_tokens = _estimate_tokens(system_prompt + "\n" + prompt)
            usage.output_tokens = _estimate_tokens(text)

        if event_error and event_error not in raw_stderr:
            raw_stderr = f"{raw_stderr}\n{event_error}".strip()

        rate_limited = detect_rate_limit(raw_stdout, raw_stderr)
        return HarnessResult(
            ok=(exit_code == 0 and not rate_limited and not event_error),
            exit_code=exit_code,
            text=text,
            raw_stdout=raw_stdout,
            raw_stderr=raw_stderr,
            duration_seconds=duration,
            usage=usage,
            rate_limited=rate_limited,
            command=cmd,
        )

    @staticmethod
    def _terminate_process_group(proc: subprocess.Popen[str]) -> tuple[str, str]:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            out, err = proc.communicate(timeout=1.5)
            return out or "", err or ""
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
            try:
                out, err = proc.communicate(timeout=1.5)
                return out or "", err or ""
            except subprocess.TimeoutExpired:
                return "", ""

    def _run_cancellable(
        self, cmd: list[str], cwd: Path, t0: float
    ) -> tuple[str, str, int]:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        deadline = t0 + self.cfg.timeout_seconds
        while True:
            if self.cancel_event is not None and self.cancel_event.is_set():
                out, err = self._terminate_process_group(proc)
                note = "Interrupted by pause/stop"
                return out, f"{note}\n{err[-400:]}".strip() if err else note, -15
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                out, err = self._terminate_process_group(proc)
                err_tail = err.strip()
                msg = f"Harness timed out after {self.cfg.timeout_seconds}s" + (
                    f"\n{err_tail[-400:]}" if err_tail else ""
                )
                return out, msg, 124
            try:
                out, err = proc.communicate(timeout=min(0.25, remaining))
                return out or "", err or "", proc.returncode
            except subprocess.TimeoutExpired:
                continue


class PiHarness(HarnessAdapter):
    """Local `pi` CLI coding harness adapter."""

    name = "pi"

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        cmd = [
            "pi",
            "-p",
            "--mode",
            "json",
            "--no-session",
            "--no-extensions",
            "--append-system-prompt",
            system_prompt,
        ]
        if self.cfg.model:
            cmd.extend(["--model", self.cfg.model])
        if self.cfg.thinking:
            cmd.extend(["--thinking", self.cfg.thinking])
        if read_only:
            cmd.extend(["--tools", "read,grep,find,ls", "--no-mcp"])
        cmd.extend(self.cfg.extra_args)
        cmd.extend(["--", prompt])
        return cmd


class ClaudeHarness(HarnessAdapter):
    """Local `claude` CLI (Claude Code) adapter."""

    name = "claude"

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        cmd = [
            "claude",
            "-p",
            "--output-format",
            "json",
            "--no-session-persistence",
            "--disable-slash-commands",
            "--append-system-prompt",
            system_prompt,
        ]
        if self.cfg.model:
            cmd.extend(["--model", self.cfg.model])
        if self.cfg.thinking:
            cmd.extend(["--effort", self.cfg.thinking])
        if read_only:
            cmd.extend(
                [
                    "--restricted",
                    "--permission-mode",
                    "plan",
                    "--permission-prompts",
                    "none",
                ]
            )
        else:
            cmd.append("--dangerously-skip-permissions")
        cmd.extend(self.cfg.extra_args)
        cmd.extend(["--", prompt])
        return cmd


class CodexHarness(HarnessAdapter):
    """Local `codex exec` CLI adapter."""

    name = "codex"

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        combined = f"{system_prompt}\n\n---\n\n{prompt}"
        cmd = [
            "codex",
            "exec",
            "--json",
            "--ephemeral",
            "-C",
            str(cwd),
            "-s",
            "read-only" if read_only else "workspace-write",
            "-c",
            'approval_policy="never"',
        ]
        if self.cfg.model:
            cmd.extend(["-m", self.cfg.model])
        if self.cfg.thinking:
            cmd.extend(["-c", f'model_reasoning_effort="{self.cfg.thinking}"'])
        cmd.extend(self.cfg.extra_args)
        cmd.extend(["--", combined])
        return cmd


class AgyHarness(HarnessAdapter):
    """Google Antigravity CLI (`agy`) adapter — uses your Antigravity subscription."""

    name = "agy"

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        combined = f"{system_prompt}\n\n---\n\n{prompt}"
        cmd = [
            "agy",
            "--output-format",
            "json",
            "--disable-slash-commands",
        ]
        if not read_only:
            cmd.extend(["--mode", "accept-edits", "--dangerously-skip-permissions"])
        if self.cfg.model:
            cmd.extend(["--model", self.cfg.model])
        if self.cfg.thinking:
            cmd.extend(["--effort", self.cfg.thinking])
        cmd.extend(self.cfg.extra_args)
        cmd.extend(["-p", combined])
        return cmd


class OpenCodeHarness(HarnessAdapter):
    """Local `opencode run` CLI adapter."""

    name = "opencode"

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        combined = f"{system_prompt}\n\n---\n\n{prompt}"
        cmd = [
            "opencode",
            "run",
            "--format",
            "json",
            "--pure",
            "--dir",
            str(cwd),
            "--agent",
            "plan" if read_only else "build",
        ]
        if not read_only:
            cmd.append("--auto")
        if self.cfg.model:
            cmd.extend(["-m", self.cfg.model])
        if self.cfg.thinking:
            cmd.extend(["--variant", self.cfg.thinking])
        cmd.extend(self.cfg.extra_args)
        cmd.extend(["--", combined])
        return cmd


MockHandler = Callable[[str, str, Path, bool], tuple[str, int]]


class MockHarness(HarnessAdapter):
    """Deterministic in-process mock harness for tests and dry-run demos."""

    name = "mock"
    _handlers: dict[str, MockHandler] = {}

    @classmethod
    def register_handler(cls, key: str, handler: MockHandler) -> None:
        cls._handlers[key] = handler

    @classmethod
    def clear_handlers(cls) -> None:
        cls._handlers.clear()

    def build_command(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
    ) -> list[str]:
        return ["mock", "--cwd", str(cwd), "--ro" if read_only else "--rw"]

    def invoke(
        self,
        *,
        prompt: str,
        system_prompt: str,
        cwd: Path,
        read_only: bool,
        sandbox_enabled: bool = False,
        sandbox_allow_network: bool = True,
        git_dir: Path | None = None,
    ) -> HarnessResult:
        t0 = time.monotonic()
        key = self.cfg.model or "default"
        handler = self._handlers.get(key) or self._handlers.get("default")
        if handler is not None:
            text, code = handler(prompt, system_prompt, cwd, read_only)
        else:
            text, code = '{"verdict": "APPROVE", "summary": "mock default", "issues": [], "confidence": 0.9}', 0
        duration = time.monotonic() - t0
        usage = HarnessUsage(
            input_tokens=_estimate_tokens(system_prompt + prompt),
            output_tokens=_estimate_tokens(text),
            cost_usd=0.001,
            estimated=False,
        )
        return HarnessResult(
            ok=(code == 0 and not detect_rate_limit(text, "")),
            exit_code=code,
            text=text,
            raw_stdout=text,
            raw_stderr="",
            duration_seconds=duration,
            usage=usage,
            rate_limited=detect_rate_limit(text, ""),
            command=self.build_command(
                prompt=prompt, system_prompt=system_prompt, cwd=cwd, read_only=read_only
            ),
        )


ADAPTERS: dict[str, type[HarnessAdapter]] = {
    "agy": AgyHarness,
    "pi": PiHarness,
    "claude": ClaudeHarness,
    "codex": CodexHarness,
    "opencode": OpenCodeHarness,
    "mock": MockHarness,
}


def create_harness(
    cfg: RoleHarnessConfig,
    *,
    cancel_event: threading.Event | None = None,
) -> HarnessAdapter:
    cls = ADAPTERS.get(cfg.harness.lower())
    if cls is None:
        raise ValueError(
            f"Unknown harness '{cfg.harness}'. Supported: {', '.join(sorted(ADAPTERS))}"
        )
    return cls(cfg, cancel_event=cancel_event)


def extract_json_block(text: str) -> Any:
    """Extract the first JSON object or array from an LLM response (fenced or raw)."""
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    candidates = [fenced.group(1).strip()] if fenced else []
    candidates.append(text.strip())

    for cand in candidates:
        try:
            return json.loads(cand)
        except json.JSONDecodeError:
            pass
        # Fallback: find outermost { ... } or [ ... ]
        for opener, closer in (("{", "}"), ("[", "]")):
            start = cand.find(opener)
            end = cand.rfind(closer)
            if start != -1 and end > start:
                try:
                    return json.loads(cand[start : end + 1])
                except json.JSONDecodeError:
                    continue
    raise ValueError("Could not parse JSON from harness output")
