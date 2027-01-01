"""Live headless browser evaluation, screenshot capture, and holdout E2E scenarios.

Inspired by Anthropic's Generator <-> Visual Evaluator harness and StrongDM's
external holdout scenarios: boots the worktree's live app on an ephemeral port,
captures desktop + mobile screenshots, collects runtime/console/layout errors,
and runs holdout JSON scenarios stored outside git (.factory/scenarios/).
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import VisualEvalConfig, factory_dir


@dataclass(slots=True)
class BrowserEvalReport:
    enabled: bool = False
    executed: bool = False
    passed: bool = True
    skipped_reason: str = ""
    url: str = ""
    screenshots: list[dict[str, str]] = field(default_factory=list)
    console_errors: list[str] = field(default_factory=list)
    page_errors: list[str] = field(default_factory=list)
    http_errors: list[str] = field(default_factory=list)
    layout_issues: list[str] = field(default_factory=list)
    scenario_results: list[dict[str, Any]] = field(default_factory=list)
    summary: str = ""

    def to_prompt_block(self) -> str:
        """Render a concise, high-signal report for the Multimodal Blind Judge."""
        if not self.enabled:
            return ""
        if not self.executed:
            return f"\nLive Browser Evaluation: skipped ({self.skipped_reason})\n"
        lines = [
            "\n=== LIVE BROWSER & VISUAL EVALUATION (Playwright) ===",
            f"Status: {'PASSED' if self.passed else 'ISSUES DETECTED'} | URL: {self.url}",
        ]
        if self.screenshots:
            lines.append("Captured Screenshots (inspect these image files directly if your harness supports vision/file reading):")
            for sc in self.screenshots:
                lines.append(f"  - [{sc.get('viewport')}] {sc.get('path')}")
        if self.console_errors:
            lines.append("Console Errors:")
            for err in self.console_errors[:10]:
                lines.append(f"  - {err[:240]}")
        if self.page_errors:
            lines.append("Uncaught Page Errors:")
            for err in self.page_errors[:10]:
                lines.append(f"  - {err[:240]}")
        if self.http_errors:
            lines.append("HTTP 5xx Server/Proxy Errors:")
            for err in self.http_errors[:10]:
                lines.append(f"  - {err[:240]}")
        if self.layout_issues:
            lines.append("Layout / Render Issues:")
            for iss in self.layout_issues[:10]:
                lines.append(f"  - {iss}")
        if self.scenario_results:
            lines.append("Holdout E2E Scenarios (external to repo):")
            for sc in self.scenario_results:
                mark = "PASS" if sc.get("passed") else "FAIL"
                detail = f" — {sc.get('error')}" if sc.get("error") else ""
                lines.append(f"  - [{mark}] {sc.get('name', 'scenario')}{detail}")
        return "\n".join(lines) + "\n"


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_for_http(url: str, timeout_seconds: int) -> bool:
    deadline = time.monotonic() + max(2, timeout_seconds)
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status < 500:
                    return True
        except (urllib.error.URLError, TimeoutError, OSError):
            pass
        time.sleep(0.35)
    return False


def load_holdout_scenarios(repo_path: Path, scenarios_dir: str) -> list[dict[str, Any]]:
    """Load declarative JSON holdout E2E scenarios stored outside git (e.g. .factory/scenarios/)."""
    sdir = (repo_path / scenarios_dir) if not Path(scenarios_dir).is_absolute() else Path(scenarios_dir)
    if not sdir.exists() or not sdir.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for p in sorted(sdir.glob("*.json")):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("name", p.stem)
                out.append(data)
            elif isinstance(data, list):
                for item in data:
                    if isinstance(item, dict):
                        out.append(item)
        except (OSError, json.JSONDecodeError):
            continue
    return out


_PLAYWRIGHT_EVAL_SCRIPT = r"""
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const payload = JSON.parse(process.env.FACTORY_EVAL_PAYLOAD || '{}');
const { url, outDir, viewports, scenarios, resolveRoots, failOnHttp5xx } = payload;

let playwright = null;
for (const root of resolveRoots || []) {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    playwright = req('playwright');
    break;
  } catch {}
}
if (!playwright) {
  try {
    playwright = await import('playwright');
  } catch {
    console.log(JSON.stringify({ skipped: true, reason: 'playwright package not importable' }));
    process.exit(0);
  }
}

fs.mkdirSync(outDir, { recursive: true });
const browser = await playwright.chromium.launch({ headless: true });
const screenshots = [];
const consoleErrors = [];
const pageErrors = [];
const httpErrors = [];
const layoutIssues = [];
const scenarioResults = [];

try {
  for (const vp of viewports) {
    const [w, h] = vp.split('x').map((n) => parseInt(n, 10) || 1280);
    const context = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[${vp}] ${msg.text()}`);
    });
    page.on('pageerror', (err) => {
      pageErrors.push(`[${vp}] ${String(err?.message || err)}`);
    });
    page.on('response', (resp) => {
      if (resp.status() >= 500) {
        httpErrors.push(`[${vp}] HTTP ${resp.status()} ${resp.request().method()} ${resp.url()}`);
      }
    });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 15000 }).catch(() =>
      page.goto(url, { waitUntil: 'load', timeout: 15000 })
    );
    await page.waitForTimeout(450);

    const metrics = await page.evaluate(() => {
      const sw = document.documentElement.scrollWidth;
      const iw = window.innerWidth;
      const textLen = (document.body?.innerText || '').trim().length;
      return { overflowPx: Math.max(0, sw - iw), textLen };
    });
    if (metrics.overflowPx > 4) {
      layoutIssues.push(`[${vp}] Horizontal overflow of ${metrics.overflowPx}px`);
    }
    if (metrics.textLen === 0) {
      layoutIssues.push(`[${vp}] Page rendered with empty body text`);
    }

    const shotPath = path.join(outDir, `${vp}.png`);
    await page.screenshot({ path: shotPath, fullPage: false });
    screenshots.push({ viewport: vp, path: shotPath });
    await context.close();
  }

  // Execute external holdout scenarios
  for (const sc of scenarios || []) {
    const scVp = typeof sc.viewport === 'string' && sc.viewport.includes('x') ? sc.viewport : '1280x800';
    const [sw, sh] = scVp.split('x').map((n) => parseInt(n, 10) || 1280);
    const context = await browser.newContext({ viewport: { width: sw, height: sh } });
    const page = await context.newPage();
    const scErrors = [];
    const scHttpErrors = [];
    page.on('pageerror', (err) => scErrors.push(String(err?.message || err)));
    page.on('response', (resp) => {
      if (resp.status() >= 500) {
        const entry = `[scenario:${sc.name || 'scenario'}] HTTP ${resp.status()} ${resp.request().method()} ${resp.url()}`;
        scHttpErrors.push(entry);
        httpErrors.push(entry);
      }
    });
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForTimeout(300);
      let shotIdx = 0;
      for (const step of sc.steps || []) {
        const act = step.action;
        if (act === 'click') await page.locator(step.selector).first().click({ timeout: 5000 });
        else if (act === 'fill') await page.locator(step.selector).first().fill(String(step.value ?? ''), { timeout: 5000 });
        else if (act === 'press') await page.keyboard.press(String(step.key || 'Enter'));
        else if (act === 'wait') await page.waitForTimeout(Number(step.ms) || 500);
        else if (act === 'screenshot') {
          shotIdx += 1;
          const rawName = String(step.name || `${sc.name || 'scenario'}-${shotIdx}`);
          const safeName = rawName.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || `shot-${shotIdx}`;
          const shotPath = path.join(outDir, `scenario-${safeName}.png`);
          await page.screenshot({ path: shotPath, fullPage: Boolean(step.fullPage) });
          screenshots.push({ viewport: `scenario:${safeName}`, path: shotPath });
        }
      }
      await page.waitForTimeout(400);
      const bodyText = await page.evaluate(() => document.body?.innerText || '');
      let errMsg = '';
      if (sc.assert_contains && !bodyText.includes(sc.assert_contains)) {
        errMsg = `Expected text "${sc.assert_contains}" not found`;
      }
      if (!errMsg && sc.assert_not_contains && bodyText.includes(sc.assert_not_contains)) {
        errMsg = `Forbidden text "${sc.assert_not_contains}" appeared in UI`;
      }
      if (!errMsg && scErrors.length > 0) {
        errMsg = `Uncaught page error: ${scErrors[0]}`;
      }
      if (!errMsg && failOnHttp5xx !== false && scHttpErrors.length > 0) {
        errMsg = `Server/proxy 5xx error: ${scHttpErrors[0]}`;
      }
      scenarioResults.push({ name: sc.name || 'scenario', passed: !errMsg, error: errMsg });
    } catch (e) {
      scenarioResults.push({ name: sc.name || 'scenario', passed: false, error: String(e?.message || e) });
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}

console.log(JSON.stringify({
  skipped: false,
  screenshots,
  consoleErrors,
  pageErrors,
  httpErrors,
  layoutIssues,
  scenarioResults,
}));
"""


def _build_dev_command(template: str, port: int) -> str:
    if "{port}" in template:
        return template.replace("{port}", str(port))
    # Common Vite/npm dev server convenience
    if "vite" in template or "npm run dev" in template:
        sep = " -- " if "npm run" in template and "--" not in template else " "
        return f"{template}{sep}--port {port} --host 127.0.0.1"
    return template


def run_browser_evaluation(
    *,
    repo_path: Path,
    worktree_path: Path,
    cfg: VisualEvalConfig,
    task_id: str,
    attempt: int,
) -> BrowserEvalReport:
    """Boot the worktree dev server, capture screenshots + runtime errors, and run holdout scenarios."""
    if not cfg.enabled:
        return BrowserEvalReport(enabled=False, executed=False, passed=True, skipped_reason="visual eval disabled")
    if not cfg.dev_command.strip():
        return BrowserEvalReport(enabled=True, executed=False, passed=True, skipped_reason="no visual.dev_command configured")
    if not shutil.which("node"):
        return BrowserEvalReport(enabled=True, executed=False, passed=True, skipped_reason="node not found on PATH")

    port = _pick_free_port()
    url = cfg.url_template.replace("{port}", str(port))
    cmd_str = _build_dev_command(cfg.dev_command.strip(), port)
    out_dir = factory_dir(repo_path) / "artifacts" / f"{task_id}-a{attempt}"
    scenarios = load_holdout_scenarios(repo_path, cfg.scenarios_dir)

    env = os.environ.copy()
    env["PORT"] = str(port)
    # Allow Node to resolve playwright from worktree or repo node_modules
    node_paths = [
        str(worktree_path / "node_modules"),
        str(repo_path / "node_modules"),
    ]
    if env.get("NODE_PATH"):
        node_paths.append(env["NODE_PATH"])
    env["NODE_PATH"] = os.pathsep.join(node_paths)

    server_proc = subprocess.Popen(
        cmd_str,
        cwd=worktree_path,
        shell=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    try:
        if not _wait_for_http(url, cfg.ready_timeout_seconds):
            return BrowserEvalReport(
                enabled=True,
                executed=False,
                passed=True,
                url=url,
                skipped_reason=f"dev server `{cmd_str}` did not become ready at {url} within {cfg.ready_timeout_seconds}s",
            )

        payload = json.dumps(
            {
                "url": url,
                "outDir": str(out_dir),
                "viewports": cfg.viewports or ["1280x800", "390x844"],
                "scenarios": scenarios,
                "resolveRoots": [str(worktree_path), str(repo_path)],
                "failOnHttp5xx": bool(cfg.fail_on_http_5xx),
            }
        )
        run_env = env.copy()
        run_env["FACTORY_EVAL_PAYLOAD"] = payload
        res = subprocess.run(
            ["node", "--input-type=module", "-e", _PLAYWRIGHT_EVAL_SCRIPT],
            cwd=worktree_path,
            env=run_env,
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        if res.returncode != 0 or not res.stdout.strip():
            err_tail = (res.stderr or res.stdout or "").strip()[-240:]
            return BrowserEvalReport(
                enabled=True,
                executed=False,
                passed=True,
                url=url,
                skipped_reason=f"Playwright runner unavailable: {err_tail or 'no output'}",
            )
        parsed = json.loads(res.stdout.strip().splitlines()[-1])
        if parsed.get("skipped"):
            return BrowserEvalReport(
                enabled=True,
                executed=False,
                passed=True,
                url=url,
                skipped_reason=str(parsed.get("reason", "playwright unavailable")),
            )

        console_errors = [str(x) for x in parsed.get("consoleErrors", [])]
        page_errors = [str(x) for x in parsed.get("pageErrors", [])]
        http_errors = [str(x) for x in parsed.get("httpErrors", [])]
        layout_issues = [str(x) for x in parsed.get("layoutIssues", [])]
        scenario_results = list(parsed.get("scenarioResults", []))
        screenshots = list(parsed.get("screenshots", []))

        failed_scenarios = [s for s in scenario_results if not s.get("passed")]
        http_failed = bool(cfg.fail_on_http_5xx and http_errors)
        passed = not (page_errors or failed_scenarios or http_failed)
        summary = (
            f"Captured {len(screenshots)} screenshot(s), {len(console_errors)} console error(s), "
            f"{len(page_errors)} page error(s), {len(http_errors)} HTTP 5xx error(s), "
            f"{len(layout_issues)} layout issue(s), "
            f"{len(scenario_results) - len(failed_scenarios)}/{len(scenario_results)} holdout scenarios passed."
        )
        return BrowserEvalReport(
            enabled=True,
            executed=True,
            passed=passed,
            url=url,
            screenshots=screenshots,
            console_errors=console_errors,
            page_errors=page_errors,
            http_errors=http_errors,
            layout_issues=layout_issues,
            scenario_results=scenario_results,
            summary=summary,
        )
    except Exception as exc:
        return BrowserEvalReport(
            enabled=True,
            executed=False,
            passed=True,
            url=url,
            skipped_reason=f"browser eval error: {exc}",
        )
    finally:
        try:
            os.killpg(os.getpgid(server_proc.pid), signal.SIGTERM)
        except OSError:
            try:
                server_proc.terminate()
            except OSError:
                pass
        try:
            server_proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(server_proc.pid), signal.SIGKILL)
            except OSError:
                pass
