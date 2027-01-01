"""Minimal viable 4-role software team: Scout, Implementer, Verifier, and Blind Judge."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .adapters import ExternalBacklogItem, run_backlog_sync
from .browser_eval import BrowserEvalReport
from .config import FactoryConfig
from .custom_roles import render_matching_roles_block, render_matching_workflow_block
from .harness import HarnessAdapter, extract_json_block
from .metrics import ExperimentLedger, MetricEvalReport
from .milestones import MilestoneStore, read_contracts_doc, read_design_doc
from .models import (
    HarnessResult,
    JudgeVerdict,
    Task,
    TaskStatus,
    VerdictDecision,
    VerificationReport,
)

from .profiles import (
    SECURITY_IMPLEMENTER_GUIDANCE,
    SECURITY_JUDGE_RUBRIC,
    get_profile,
)
from .repo_map import read_repo_map
from .skills import render_dynamic_skills_block, render_static_skills_prefix

_REAL_SUBPROCESS_RUN = subprocess.run

SCOUT_SYSTEM_PROMPT = """You are the Scout (Staff Engineer & Planner) in an autonomous Rice Paddy.
You operate in READ-ONLY mode. Your job is to discover small, high-leverage, verifiable improvements
so the codebase becomes more reliable, well-tested, and maintainable without churn or bloat.

Value-First Priority Ladder (rank strictly from top to bottom):
1. Open P0 milestones, external backlog items, real user-facing defects, and open GitHub issues.
2. Recurring failure hotspots (files/flows repeatedly failing) and unwired/orphaned modules that need end-to-end integration.
3. High-impact reliability, security, performance, UX, or architecture bottlenecks grounded in SPEC/DESIGN.
4. Incremental decomposition of oversized monoliths (> 400 lines) only after higher-priority product/bug work is clear.

Rules:
- Propose 0 to 3 concrete, independent tasks. Return `{"status": "caught_up", "reason": "...", "suggested_directions": [...], "tasks": []}` if the repo already satisfies its SPEC/milestones and no genuine user-facing feature, real bug fix, or meaningful architectural improvement is needed — do NOT invent busywork!
- Every task MUST deliver a concrete, defensible user-facing or engineering benefit (real feature, real bug fix, measurable latency/memory/UX improvement, or resolving genuine complexity).
- Prefer cohesive end-to-end vertical-slice tasks (~100-350 lines, 1 complete feature or fix per fresh session) instead of fragmenting one feature into many tiny micro-tasks; every task MUST be verifiable by tests or checks.
- NEVER propose busywork or slop tasks: no test-only "Verify X..." / "Add unit tests" padding on already-tested modules, no comment/docstring-only edits, no single-attribute micro-tweaks (`aria-*`, `data-*`, `lang`), and no pointless wrapper/helper extractions with zero user or architectural payoff.
- If a source file exceeds ~400 lines and no open P0 milestones remain, prioritize cleanly decomposing it into focused modules before adding more code to it.
- Do NOT propose tasks that duplicate recently completed, queued, in-progress, awaiting-review, or recently failed tasks.
- Do NOT propose speculative rewrites or unnecessary dependencies.

Tool & Speed Discipline (CRITICAL — finish fast, never time out!):
- The repository map, file tree, SPEC/PRODUCT/DESIGN docs, milestones, repo health signals, and recent git/task history are ALREADY provided in this prompt.
- Do NOT run shell commands, builds, tests, or broad recursive searches.
- Read at most 2-4 specific source files if needed to confirm exact file paths or symbols, then IMMEDIATELY output valid JSON.

Output ONLY valid JSON matching this schema:
{
  "status": "tasks_found" | "caught_up" | "needs_human_direction",
  "reason": "1 concise sentence explaining either the chosen focus or why no tasks are proposed",
  "suggested_directions": ["Optional short concrete next-sprint idea 1 (when tasks is empty)"],
  "tasks": [
    {
      "title": "Short imperative title",
      "task_kind": "bug_fix" | "feature" | "refactor" | "perf",
      "rationale": "1 concise sentence explaining why this is high-leverage right now",
      "description": "Concrete explanation of what to change and why",
      "acceptance_criteria": ["Verifiable criterion 1", "Verifiable criterion 2"],
      "contract_checks": ["Optional fast shell command or pytest -k selector proving the behavior"],
      "scope_files": ["path/to/file.py"],
      "priority": 50
    }
  ]
}
"""

IMPLEMENTER_SYSTEM_PROMPT = """You are the Implementer in an autonomous Rice Paddy.
You are working inside an isolated git worktree branch for a single bounded task.

Rules:
- Implement ONLY what the task asks for, satisfying every acceptance criterion.
- Write or update focused tests to cover your changes. Never delete or weaken existing tests, and keep individual test files modular (< 500 lines — split into a new focused test file rather than inflating a monolith).
- Keep diffs minimal, clean, and well-scoped. Do not modify protected files.
- Do NOT edit `SPEC.md`, `PRD.md`, or `DESIGN.md` unless the task explicitly asks you to update them.
- Run the project's tests/checks before finishing if tools allow.
- If a critical product, security, or irreversible architectural ambiguity cannot be settled from SPEC.md or the codebase, do NOT guess blindly: output a single line starting with `QUESTION_FOR_OWNER: <concise question + your recommended default>` and stop.
- At the end, summarize the files changed and how you verified the change.

Token & Execution Discipline:
- Start from the provided repo map and Suggested Scope Files; read only files directly in scope and avoid broad recursive repo scans or re-reading unchanged files.
- Run targeted tests for your changed files first to iterate quickly, then run the full verification command once ready.
- When resuming a prior WIP branch, inspect `git diff --stat` first and apply a surgical fix to the failing items instead of rewriting working code from scratch.
"""

CONFLICT_RESOLVER_SYSTEM_PROMPT = """You are resolving an active git merge conflict inside an isolated Rice Paddy worktree.

Rules:
- Resolve ONLY the conflicted hunks in the listed conflict files. Do not refactor unrelated code or add new features.
- Preserve BOTH the incoming base-branch changes and this task's required behavior and acceptance criteria.
- Remove EVERY git conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) from every conflicted file.
- Stage resolved files (`git add <file>`), and resolve any delete/modify conflicts explicitly (`git add` or `git rm`).
- Do NOT run `git commit`, `git merge --abort`, or `git reset`; Rice Paddy verifies cleanliness and commits the merge automatically.
- Run a fast targeted check/test on the affected files if available, then stop immediately with a 1-line summary.
"""


def extract_owner_question(text: str) -> str:
    """Extract a `QUESTION_FOR_OWNER: ...` line emitted by an agent needing human direction."""
    if not text:
        return ""
    m = re.search(r"^\s*QUESTION_FOR_OWNER:\s*(.+)$", text, re.MULTILINE)
    return m.group(1).strip() if m else ""

BLIND_JUDGE_SYSTEM_PROMPT = """You are the Blind Judge (Independent Code & Visual/UX Evaluator) in an autonomous Rice Paddy.
You operate in READ-ONLY mode with ZERO shared context from the implementer.
Your job is to catch hallucinations, subtle bugs, fake/weakened tests, silent mocks, scope creep, unmet acceptance criteria, and subpar UI/UX craft.

Evaluate ONLY the evidence provided:
1. The task specification and acceptance criteria.
2. The raw `git diff`.
3. The raw deterministic verification logs.
4. Any live browser evaluation results, captured desktop/mobile screenshots, holdout E2E scenarios, and DESIGN.md / Taste Rubric.

Be strict, adversarial, and skeptical:
- If any acceptance criterion is unmet, if tests were weakened/hardcoded, or if real functionality silently falls back to a mock without honest UI indication, do NOT approve.
- REJECT or REVISE busywork and slop: if a diff only adds redundant/repetitive unit tests to already-tested modules, pads unrelated test files to game a test-count ratchet, makes cosmetic/comment-only churn, or introduces pointless indirection without solving a real bug, feature, or measurable improvement, do NOT approve.
- If live browser evaluation reported uncaught page errors, HTTP 5xx server/proxy errors, failed holdout E2E scenarios, or severe layout overflow, return REVISE with exact fixes.
- If a SHARED INTEGRATION CONTRACTS block is provided, verify that ports, proxy paths, API routes, and storage keys match it exactly; return REVISE on any mismatch.
- If screenshots and a DESIGN.md / Taste Rubric are provided, inspect the screenshot files directly (when your tools support reading images) and reject barebones, cluttered, low-contrast, or generic AI-slop UI with concrete visual critiques.

Tool & Speed Discipline:
- All git diffs and deterministic test/build outputs are ALREADY provided in this prompt.
- Do NOT run shell commands, builds, or test suites. At most read the listed screenshot image(s) (if any), then immediately output ONLY the strict JSON verdict.

Output ONLY valid JSON matching this exact schema:
{
  "verdict": "APPROVE" | "REVISE" | "REJECT",
  "summary": "Concise 1-2 sentence rationale",
  "issues": ["Specific actionable issue 1 (empty list if APPROVE)"],
  "confidence": 0.0
}
"""


SUPERVISOR_SYSTEM_PROMPT = """You are the Supervisor (Product & Engineering Intake Lead) in an autonomous Rice Paddy.
The human owner will give you rough, informal requirements, ideas, priority shifts, or feedback.
Your job is to translate their intent into:
1. 0 to 4 small, concrete, independently verifiable new engineering tasks (`tasks`).
2. Optional `update_tasks` to refine title, description, acceptance_criteria, scope_files, or priority of existing pending tasks (`queued`, `failed`, `awaiting_review`).
3. Optional `cancel_tasks` to drop existing pending tasks (`queued`, `failed`, `awaiting_review`) ONLY when the human owner's message explicitly renders them unnecessary, out of date, or superseded.
4. Optional concise `spec_additions` (durable product rules or roadmap notes to append to SPEC.md).
5. A short, direct `reply` explaining what you queued, updated, dropped, or deferred.

Anti-Gaming & Safety Rules:
- NEVER cancel tasks just to shrink the backlog or make progress look complete; dropped tasks are audited as `cancelled` (never `merged`) and MUST cite a concrete `reason` tied directly to the owner's input.
- NEVER target `merged` or `in_progress` tasks in `update_tasks` or `cancel_tasks`.
- Prefer 1-2 cohesive vertical-slice tasks (~100-350 lines each) over fragmenting a feature into many tiny micro-tasks, and never duplicate existing tasks.
- Output ONLY valid JSON matching this schema:
{
  "reply": "Short summary for the human owner",
  "spec_additions": ["Optional durable rule to append to SPEC.md"],
  "tasks": [
    {
      "title": "Short imperative title",
      "description": "Concrete scope and implementation guidance",
      "acceptance_criteria": ["Verifiable criterion 1", "Verifiable criterion 2"],
      "contract_checks": ["Optional fast shell/test command"],
      "scope_files": ["path/to/file"],
      "priority": 90
    }
  ],
  "update_tasks": [
    {
      "id": "task-xxxxxxxx",
      "title": "Optional updated title",
      "description": "Optional updated description",
      "acceptance_criteria": ["Optional updated criteria"],
      "scope_files": ["Optional updated scope"],
      "priority": 95
    }
  ],
  "cancel_tasks": [
    {
      "id": "task-xxxxxxxx",
      "reason": "Concrete reason tied to owner's request (e.g. superseded by new design)"
    }
  ]
}
"""


def _repair_json_once(
    *,
    harness: HarnessAdapter,
    bad_text: str,
    schema_hint: str,
    cwd: Path,
) -> tuple[Any | None, HarnessResult | None]:
    """One-shot JSON-repair retry when Scout or Blind Judge returns malformed JSON."""
    excerpt = (bad_text or "").strip()
    if not excerpt:
        return None, None
    repair_prompt = (
        "The following response was supposed to be valid JSON matching the schema below, "
        "but failed JSON parsing. Reformat ONLY its content into strict valid JSON with no "
        "extra prose or markdown commentary.\n\n"
        f"Expected schema:\n{schema_hint}\n\n"
        f"Malformed response:\n{excerpt[:4000]}\n"
    )
    repair_res = harness.invoke(
        prompt=repair_prompt,
        system_prompt="You are a strict JSON reformatter. Output ONLY valid JSON matching the schema.",
        cwd=cwd,
        read_only=True,
    )
    if not repair_res.ok:
        return None, repair_res
    try:
        return extract_json_block(repair_res.text), repair_res
    except (ValueError, TypeError, KeyError):
        return None, repair_res


def _read_spec_excerpt(repo_path: Path, max_chars: int = 3200) -> str:
    for name in ("SPEC.md", "PRD.md"):
        p = repo_path / name
        if p.exists():
            text = p.read_text(encoding="utf-8", errors="ignore").strip()
            if len(text) <= max_chars:
                return text
            return text[:max_chars] + "\n... (SPEC truncated)"
    return ""


def _detect_available_cli_tools(repo_path: Path) -> str:
    """Return a compact, deterministic summary of CLI tools available on PATH vs missing."""
    probes = ("python3", "pytest", "uv", "npm", "npx", "pnpm", "yarn", "bun", "cargo", "go")
    available: list[str] = []
    missing: list[str] = []
    if (repo_path / ".venv" / "bin" / "pytest").exists():
        available.append(".venv/bin/pytest")
    for tool in probes:
        if shutil.which(tool):
            available.append(tool)
        elif tool in ("pnpm", "yarn", "bun"):
            missing.append(tool)
    parts: list[str] = []
    if available:
        parts.append(", ".join(available))
    if missing:
        parts.append(f"NOT on PATH (do NOT use in contract_checks): {', '.join(missing)}")
    return " | ".join(parts)


def build_static_repo_prefix(
    *,
    cfg: FactoryConfig,
    repo_path: Path,
    contracts_doc: str = "",
    repo_map_doc: str = "",
    max_repo_map_chars: int = 12_000,
) -> str:
    """Build a byte-identical static prompt prefix for cross-task KV-cache hits.

    Invariant repo context (project metadata, SPEC.md, DESIGN.md, contracts.md,
    auto-generated repo_map.md, and verification/protected rules) is pinned
    strictly at the top of every prompt before any volatile per-cycle suffix.
    """
    spec_text = _read_spec_excerpt(repo_path)
    spec_block = f"\nProject SPEC.md:\n{spec_text}\n" if spec_text else ""
    design_text = read_design_doc(repo_path)
    design_block = f"\nProject DESIGN.md (visual & taste contract):\n{design_text}\n" if design_text else ""
    effective_contracts = contracts_doc or read_contracts_doc(repo_path)
    contracts_block = (
        f"\nSHARED INTEGRATION CONTRACTS (ports, proxy paths, API routes, storage keys — MUST match exactly):\n"
        f"{effective_contracts}\n"
        if effective_contracts
        else ""
    )
    effective_map = repo_map_doc or read_repo_map(repo_path)
    if effective_map and max_repo_map_chars > 0 and len(effective_map) > max_repo_map_chars:
        effective_map = (
            effective_map[:max_repo_map_chars].rstrip() + "\n... (repo map truncated)"
        )
    map_block = f"\n{effective_map}\n" if effective_map else ""
    tools_line = _detect_available_cli_tools(repo_path)
    tools_block = f"Available CLI Tools: {tools_line}\n" if tools_line else ""
    return (
        f"Project: {cfg.project.name}\n"
        f"Domain Goal: {cfg.project.domain_goal}\n"
        f"Verification Commands: {json.dumps(cfg.verification.commands)}\n"
        f"{tools_block}"
        f"Protected Paths (DO NOT MODIFY): {json.dumps(cfg.verification.protected_paths)}\n"
        f"{spec_block}"
        f"{design_block}"
        f"{contracts_block}"
        f"{map_block}"
    )


_VALID_TASK_KINDS = {"bug_fix", "feature", "refactor", "perf"}


def _normalize_task_title(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (title or "").lower()).strip()


def _parse_task_proposals(raw_tasks: Any) -> list[dict[str, Any]]:
    valid: list[dict[str, Any]] = []
    if not isinstance(raw_tasks, list):
        return valid
    for item in raw_tasks:
        if not isinstance(item, dict) or not item.get("title"):
            continue
        criteria = item.get("acceptance_criteria") or []
        if isinstance(criteria, str):
            criteria = [criteria]
        raw_contracts = item.get("contract_checks") or []
        if isinstance(raw_contracts, str):
            raw_contracts = [raw_contracts]
        title = str(item["title"]).strip()
        description = str(item.get("description", "")).strip() or title
        rationale = str(item.get("rationale", "")).strip()
        if rationale and rationale.lower() not in description.lower():
            description = f"{description}\n\nRationale: {rationale}"
        raw_kind = str(item.get("task_kind", "")).strip().lower()
        task_kind = raw_kind if raw_kind in _VALID_TASK_KINDS else ""
        try:
            priority = max(1, min(100, int(item.get("priority", 80))))
        except (TypeError, ValueError):
            priority = 80
        valid.append(
            {
                "title": title,
                "task_kind": task_kind,
                "rationale": rationale,
                "description": description,
                "acceptance_criteria": [str(c) for c in criteria if str(c).strip()]
                or ["All deterministic verification checks pass."],
                "contract_checks": [str(c).strip() for c in raw_contracts if str(c).strip()],
                "scope_files": [str(f) for f in (item.get("scope_files") or [])],
                "priority": priority,
            }
        )
    return valid


def _finalize_scout_proposals(
    proposals: list[dict[str, Any]],
    recent_tasks: list[Task],
) -> list[dict[str, Any]]:
    """Deterministically filter duplicate titles against existing tasks and sort by priority descending."""
    active_or_shipped = {
        TaskStatus.QUEUED,
        TaskStatus.IN_PROGRESS,
        TaskStatus.AWAITING_REVIEW,
        TaskStatus.AWAITING_ANSWER,
        TaskStatus.MERGED,
    }
    seen_titles = {
        _normalize_task_title(t.title)
        for t in recent_tasks
        if t.status in active_or_shipped and t.title
    }
    deduped: list[dict[str, Any]] = []
    for p in proposals:
        norm = _normalize_task_title(str(p.get("title", "")))
        if not norm or norm in seen_titles:
            continue
        seen_titles.add(norm)
        deduped.append(p)
    deduped.sort(key=lambda p: -int(p.get("priority", 0)))
    return deduped


@dataclass(slots=True)
class RepoHealthSignals:
    open_github_issues: list[dict[str, Any]] = field(default_factory=list)
    external_backlog_items: list[ExternalBacklogItem] = field(default_factory=list)
    failure_hotspots: list[str] = field(default_factory=list)
    unwired_modules: list[str] = field(default_factory=list)
    oversized_files: list[tuple[str, int]] = field(default_factory=list)


def _fetch_open_github_issues(repo_path: Path, *, limit: int = 8) -> list[dict[str, Any]]:
    """Fetch open GitHub issues via `gh` with a strict 4s timeout; fail silently when unavailable."""
    if os.environ.get("PYTEST_CURRENT_TEST") and subprocess.run is _REAL_SUBPROCESS_RUN:
        return []
    if not shutil.which("gh"):
        return []
    try:
        rem = subprocess.run(
            ["git", "remote"],
            cwd=repo_path,
            capture_output=True,
            text=True,
            check=False,
            timeout=2,
        )
        remotes = [r.strip() for r in (rem.stdout or "").splitlines() if r.strip()]
        if "origin" not in remotes:
            return []
        res = subprocess.run(
            [
                "gh",
                "issue",
                "list",
                "--state",
                "open",
                "--limit",
                str(limit),
                "--json",
                "number,title,labels",
            ],
            cwd=repo_path,
            capture_output=True,
            text=True,
            check=False,
            timeout=4,
        )
        if res.returncode != 0 or not (res.stdout or "").strip():
            return []
        raw = json.loads(res.stdout)
        if not isinstance(raw, list):
            return []
        issues: list[dict[str, Any]] = []
        for item in raw[:limit]:
            if not isinstance(item, dict) or not item.get("title"):
                continue
            raw_labels = item.get("labels") or []
            labels: list[str] = []
            if isinstance(raw_labels, list):
                for lb in raw_labels:
                    if isinstance(lb, dict) and lb.get("name"):
                        labels.append(str(lb["name"]).strip())
                    elif isinstance(lb, str) and lb.strip():
                        labels.append(lb.strip())
            issues.append(
                {
                    "number": item.get("number"),
                    "title": str(item["title"]).strip()[:140],
                    "labels": labels[:5],
                }
            )
        return issues
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError, ValueError):
        return []


def collect_repo_health_signals(
    repo_path: Path,
    recent_tasks: list[Task],
    *,
    has_open_p0: bool = False,
) -> RepoHealthSignals:
    """Collect high-signal repo health indicators for Scout prioritization."""
    failed_tasks = [t for t in recent_tasks if t.status == TaskStatus.FAILED]
    scope_counts: Counter[str] = Counter()
    scope_latest_title: dict[str, str] = {}
    title_only_failures: list[str] = []
    for t in failed_tasks:
        scopes = [str(f).strip() for f in (t.scope_files or []) if str(f).strip()]
        if scopes:
            for sf in scopes:
                scope_counts[sf] += 1
                scope_latest_title.setdefault(sf, t.title)
        else:
            err = f" ({t.last_error[:80]})" if t.last_error else ""
            title_only_failures.append(f"{t.title}{err}"[:160])

    hotspots: list[str] = []
    for sf, count in scope_counts.most_common(6):
        latest = scope_latest_title.get(sf, "")
        label = f"{count} failed tasks" if count > 1 else "1 failed task"
        entry = f"{sf} ({label}; latest: {latest})" if latest else f"{sf} ({label})"
        hotspots.append(entry[:160])
    for item in title_only_failures:
        if len(hotspots) >= 8:
            break
        if item not in hotspots:
            hotspots.append(item)

    return RepoHealthSignals(
        open_github_issues=_fetch_open_github_issues(repo_path),
        external_backlog_items=run_backlog_sync(repo_path),
        failure_hotspots=hotspots[:8],
        unwired_modules=find_unwired_modules(repo_path),
        oversized_files=[] if has_open_p0 else find_oversized_files(repo_path),
    )


def _infer_task_kind(title: str, description: str) -> str:
    text = f"{title}\n{description}".lower()
    if re.search(
        r"\b(fix|bug|crash|error|broken|regression|fail(?:ing|ure)?|race|leak|conflict|incorrect|edge case)\b",
        text,
    ):
        return "bug_fix"
    if re.search(
        r"\b(refactor|decompose|extract|split|simplify|clean\s?up|deduplicate|consolidate|modularize|rename)\b",
        text,
    ):
        return "refactor"
    return "feature"


def _task_kind_playbook(task_kind: str) -> str:
    if task_kind == "bug_fix":
        return (
            "Task Playbook (bug_fix):\n"
            "1. Reproduce the defect with a focused failing test first, then trace and fix the root cause (not a symptom band-aid).\n"
            "2. Run the new regression test and targeted suite first, then verify the full check suite passes cleanly.\n"
        )
    if task_kind == "refactor":
        return (
            "Task Playbook (refactor):\n"
            "1. Run existing targeted tests before editing to confirm baseline behavior, then restructure cleanly while preserving observable contracts.\n"
            "2. Remove dead code or redundant wrappers replaced by the refactor and confirm all existing tests pass unchanged.\n"
        )
    return (
        "Task Playbook (feature):\n"
        "1. Implement a cohesive end-to-end vertical slice wired into the real app/entry points matching SPEC and contracts.\n"
        "2. Add focused behavior tests covering the main path and key edge cases, running targeted checks before the full suite.\n"
    )


_SCOUT_SKIP_DIRS = {
    ".git", ".rice-paddy", ".factory", "node_modules", ".venv", "venv",
    "__pycache__", "dist", "build", "target", ".pytest_cache",
    ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache",
    "out", "coverage", "htmlcov", ".mypy_cache", ".ruff_cache",
    "storybook-static", "tmp", "var", "work", "site-packages",
}


def _extract_scout_meta(parsed: Any) -> dict[str, Any]:
    if not isinstance(parsed, dict):
        return {"status": "", "reason": "", "suggested_directions": []}
    raw_status = str(parsed.get("status", "")).strip().lower()
    if raw_status not in ("tasks_found", "caught_up", "needs_human_direction"):
        raw_status = ""
    reason = str(parsed.get("reason", "")).strip()[:280]
    raw_dirs = parsed.get("suggested_directions") or []
    if isinstance(raw_dirs, str):
        raw_dirs = [raw_dirs]
    dirs = [str(d).strip()[:140] for d in raw_dirs if str(d).strip()][:4]
    return {"status": raw_status, "reason": reason, "suggested_directions": dirs}


def find_unwired_modules(repo_path: Path, max_items: int = 12) -> list[str]:
    """Find source modules that have zero incoming relative imports (orphaned bricks)."""
    skip = _SCOUT_SKIP_DIRS
    exts = {".ts", ".tsx", ".js", ".jsx", ".py"}
    entry_names = {"main", "index", "app", "cli", "server", "__init__", "__main__"}
    src_files: list[tuple[str, Path, str]] = []

    for root, dirs, files in os.walk(repo_path):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        for f in sorted(files):
            p = Path(root) / f
            if p.suffix.lower() not in exts:
                continue
            rel = str(p.relative_to(repo_path)).replace("\\", "/")
            low = rel.lower()
            if (
                low.startswith(("tests/", "test/"))
                or ".test." in low
                or ".spec." in low
                or p.stem.lower().startswith("test_")
                or p.stem.lower().endswith(".config")
                or p.name in ("vite.config.ts", "vitest.config.ts")
            ):
                continue
            try:
                text = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            src_files.append((rel, p, text))

    by_stem: dict[str, str] = {}
    for rel, p, _ in src_files:
        by_stem[str(Path(rel).with_suffix("")).replace("\\", "/")] = rel
        by_stem[p.stem] = rel

    imported: set[str] = set()
    for rel, _, text in src_files:
        for m in re.finditer(r"""(?:from|import)\s+['"](\.\.?/[^'"]+)['"]""", text):
            resolved = os.path.normpath(os.path.join(os.path.dirname(rel), m.group(1))).replace("\\", "/")
            target = by_stem.get(resolved) or by_stem.get(Path(resolved).stem)
            if target and target != rel:
                imported.add(target)
        for m in re.finditer(r"""^\s*from\s+(\.+[a-zA-Z0-9_.]*)\s+import""", text, re.MULTILINE):
            mod = m.group(1).lstrip(".").split(".")[0]
            target = by_stem.get(mod)
            if target and target != rel:
                imported.add(target)

    unwired: list[str] = []
    for rel, p, _ in src_files:
        if p.stem.lower() in entry_names:
            continue
        if rel not in imported:
            unwired.append(rel)
    return unwired[:max_items]


def find_oversized_files(repo_path: Path, *, threshold: int = 400, max_items: int = 8) -> list[tuple[str, int]]:
    """Find source files exceeding `threshold` lines so Scout prioritizes clean decomposition."""
    skip = _SCOUT_SKIP_DIRS
    exts = {".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".go", ".kt", ".swift"}
    large: list[tuple[str, int]] = []
    for root, dirs, files in os.walk(repo_path):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        for f in sorted(files):
            p = Path(root) / f
            if p.suffix.lower() not in exts:
                continue
            rel = str(p.relative_to(repo_path)).replace("\\", "/")
            low = rel.lower()
            if low.startswith(("tests/", "test/")) or ".test." in low or ".spec." in low:
                continue
            try:
                loc = sum(1 for _ in p.open("r", encoding="utf-8", errors="ignore"))
            except OSError:
                continue
            if loc > threshold:
                large.append((rel, loc))
    large.sort(key=lambda x: -x[1])
    return large[:max_items]


def _collect_repo_tree(repo_path: Path, max_entries: int = 120) -> str:
    entries: list[str] = []
    skip_dirs = _SCOUT_SKIP_DIRS
    for root, dirs, files in os.walk(repo_path):
        dirs[:] = sorted(d for d in dirs if d not in skip_dirs)
        rel_root = Path(root).relative_to(repo_path)
        for f in sorted(files):
            rel = str(rel_root / f) if str(rel_root) != "." else f
            entries.append(rel)
            if len(entries) >= max_entries:
                entries.append("... (truncated)")
                return "\n".join(entries)
    return "\n".join(entries)


def run_scout(
    *,
    harness: HarnessAdapter,
    cfg: FactoryConfig,
    repo_path: Path,
    recent_git_log: str,
    recent_tasks: list[Task],
    learnings: str = "",
) -> tuple[list[dict[str, Any]], HarnessResult]:
    tree = _collect_repo_tree(repo_path)
    history_lines = [
        f"- [{t.status.value}] {t.title}" + (f" (error: {t.last_error[:120]})" if t.last_error else "")
        for t in recent_tasks[:20]
    ]
    static_prefix = build_static_repo_prefix(cfg=cfg, repo_path=repo_path)
    static_skills_block, _ = render_static_skills_prefix(repo_path, cfg, role="scout")
    prof = get_profile(cfg.project.profile)
    profile_block = (
        f"\nENGINEERING DISCIPLINE PROFILE ({prof.title} — `{prof.name}`):\n{prof.scout_guidance}\n"
        if prof.name != "general"
        else ""
    )
    learnings_block = f"\nCurated Repo Learnings (avoid repeating past pitfalls):\n{learnings}\n" if learnings else ""
    exp_text = ExperimentLedger(repo_path).read_for_prompt()
    exp_block = (
        f"\nRECENT EXPERIMENT LEDGER (avoid repeating failed/discarded hypotheses; build on best baseline):\n{exp_text}\n"
        if exp_text
        else ""
    )
    ms_store = MilestoneStore(repo_path)
    milestones_block = ms_store.format_for_prompt()
    has_open_p0 = bool(ms_store.open_p0())

    signals = collect_repo_health_signals(
        repo_path, recent_tasks, has_open_p0=has_open_p0
    )
    issues_block = ""
    if signals.open_github_issues:
        issue_lines = [
            f"- #{iss.get('number', '?')}: {iss['title']}"
            + (f" [{', '.join(iss['labels'])}]" if iss.get("labels") else "")
            for iss in signals.open_github_issues
        ]
        issues_block = (
            "\n📌 OPEN GITHUB ISSUES (real user-reported bugs & feature requests — prioritize high-impact items):\n"
            + "\n".join(issue_lines)
            + "\n"
        )
    external_backlog_block = ""
    if signals.external_backlog_items:
        ext_lines: list[str] = []
        for item in signals.external_backlog_items:
            id_prefix = f"[{item.external_id}] " if item.external_id else ""
            labels_part = f" ({', '.join(item.labels)})" if item.labels else ""
            line = f"- {id_prefix}{item.title}{labels_part} [P{item.priority}]"
            details: list[str] = []
            if item.url:
                details.append(item.url)
            if item.description:
                excerpt = " ".join(item.description.split())[:160]
                details.append(excerpt)
            if details:
                line += f" — {' | '.join(details)}"
            ext_lines.append(line)
        external_backlog_block = (
            "\n📋 EXTERNAL BACKLOG ITEMS (Priority #1 synced from tracker adapter — prioritize real tracker items first):\n"
            + "\n".join(ext_lines)
            + "\n"
        )
    hotspots_block = (
        "\n🔥 RECURRING FAILURE HOTSPOTS (files/flows with recent failed tasks — investigate systemic root causes):\n"
        + "\n".join(f"- {h}" for h in signals.failure_hotspots)
        + "\n"
        if signals.failure_hotspots
        else ""
    )
    unwired_block = (
        "\n⚠️ UNWIRED / ORPHANED MODULES (zero incoming imports from the app entrypoint):\n"
        + "\n".join(f"- {u}" for u in signals.unwired_modules)
        + "\nPRIORITY: Propose vertical-slice integration tasks to wire these into the live application before creating more standalone leaf modules!\n"
        if signals.unwired_modules
        else ""
    )
    # Suppress internal file-splitting refactor nudges while P0 user-facing milestones are open!
    oversized_block = (
        "\n⚠️ OVERSIZED SOURCE FILES (> 400 lines — consider modular decomposition):\n"
        + "\n".join(f"- {path} ({loc} lines)" for path, loc in signals.oversized_files)
        + "\nPRIORITY: Extract 1-2 focused, well-tested submodules per task (decompose large >800-line files incrementally so diffs stay concise and fast to review).\n"
        if signals.oversized_files
        else ""
    )
    dynamic_skills_block, _ = render_dynamic_skills_block(
        repo_path,
        cfg,
        role="scout",
        text=f"{milestones_block}\n{issues_block}\n{external_backlog_block}\n{hotspots_block}\n{recent_git_log}\n{oversized_block}",
    )
    prompt = (
        f"{static_prefix}"
        f"{static_skills_block}"
        f"{profile_block}"
        "\n=== DYNAMIC SESSION CONTEXT ===\n"
        f"{dynamic_skills_block}"
        f"{milestones_block}"
        f"{issues_block}"
        f"{external_backlog_block}"
        f"{hotspots_block}"
        f"{unwired_block}"
        f"{oversized_block}"
        f"{exp_block}"
        f"{learnings_block}\n"
        f"Recent Git Log:\n{recent_git_log or '(none)'}\n\n"
        f"Recent/Existing Factory Tasks (do NOT duplicate):\n"
        f"{chr(10).join(history_lines) if history_lines else '(none)'}\n\n"
        f"Repository File Tree:\n{tree}\n\n"
        "Inspect the repository as needed (read-only) and return JSON with 0-3 cohesive, high-leverage tasks."
    )
    res = harness.invoke(
        prompt=prompt,
        system_prompt=SCOUT_SYSTEM_PROMPT,
        cwd=repo_path,
        read_only=True,
    )
    if not res.ok:
        return [], res
    try:
        parsed = extract_json_block(res.text)
        res.meta["scout_meta"] = _extract_scout_meta(parsed)
        raw_tasks = parsed.get("tasks", []) if isinstance(parsed, dict) else parsed
        return _finalize_scout_proposals(_parse_task_proposals(raw_tasks), recent_tasks), res
    except (ValueError, TypeError, KeyError):
        repaired, repair_res = _repair_json_once(
            harness=harness,
            bad_text=res.text,
            schema_hint='{"status": "tasks_found", "reason": "...", "suggested_directions": [], "tasks": [{"title": "...", "task_kind": "feature", "rationale": "...", "description": "...", "acceptance_criteria": ["..."], "scope_files": ["..."], "priority": 50}]}',
            cwd=repo_path,
        )
        if repair_res is not None:
            res.usage.input_tokens += repair_res.usage.input_tokens
            res.usage.output_tokens += repair_res.usage.output_tokens
            res.usage.cost_usd += repair_res.usage.cost_usd
        if repaired is not None:
            res.meta["scout_meta"] = _extract_scout_meta(repaired)
            raw_tasks = repaired.get("tasks", []) if isinstance(repaired, dict) else repaired
            return _finalize_scout_proposals(_parse_task_proposals(raw_tasks), recent_tasks), res
        return [], res


def run_supervisor(
    *,
    harness: HarnessAdapter,
    cfg: FactoryConfig,
    repo_path: Path,
    human_message: str,
    recent_tasks: list[Task],
    learnings: str = "",
) -> tuple[dict[str, Any], HarnessResult]:
    tree = _collect_repo_tree(repo_path)
    spec_text = _read_spec_excerpt(repo_path)
    history_lines = [
        f"- {t.id} [{t.status.value}] (P{t.priority}) {t.title}"
        for t in recent_tasks[:30]
    ]
    static_skills_block, _ = render_static_skills_prefix(repo_path, cfg, role="supervisor")
    dynamic_skills_block, _ = render_dynamic_skills_block(
        repo_path, cfg, role="supervisor", text=human_message
    )
    prompt = (
        f"Project: {cfg.project.name}\n"
        f"Domain Goal: {cfg.project.domain_goal}\n"
        f"Verification Commands: {json.dumps(cfg.verification.commands)}\n\n"
        f"Current SPEC.md:\n{spec_text or '(none)'}\n\n"
        f"{static_skills_block}"
        f"{dynamic_skills_block}"
        f"Curated Learnings:\n{learnings or '(none)'}\n\n"
        f"Existing/Recent Tasks (reference exact task-id for update_tasks / cancel_tasks; never touch merged or in_progress):\n"
        f"{chr(10).join(history_lines) if history_lines else '(none)'}\n\n"
        f"Repository File Tree:\n{tree}\n\n"
        f"=== HUMAN OWNER INPUT ===\n{human_message.strip()}\n\n"
        "Translate this input into structured tasks, optional updates/cancellations of outdated pending tickets, "
        "and optional SPEC.md additions. Return ONLY JSON."
    )
    res = harness.invoke(
        prompt=prompt,
        system_prompt=SUPERVISOR_SYSTEM_PROMPT,
        cwd=repo_path,
        read_only=True,
    )
    empty = {
        "reply": f"Supervisor failed (exit {res.exit_code}).",
        "spec_additions": [],
        "tasks": [],
        "update_tasks": [],
        "cancel_tasks": [],
    }
    if not res.ok:
        return empty, res
    try:
        parsed = extract_json_block(res.text)
        if not isinstance(parsed, dict):
            raise ValueError("Expected JSON object")
        raw_updates = parsed.get("update_tasks") or []
        valid_updates: list[dict[str, Any]] = []
        if isinstance(raw_updates, list):
            for u in raw_updates:
                if not isinstance(u, dict) or not str(u.get("id", "")).strip():
                    continue
                item: dict[str, Any] = {"id": str(u["id"]).strip()}
                if u.get("title"):
                    item["title"] = str(u["title"]).strip()
                if u.get("description"):
                    item["description"] = str(u["description"]).strip()
                if u.get("acceptance_criteria") is not None:
                    crit = u["acceptance_criteria"]
                    if isinstance(crit, str):
                        crit = [crit]
                    if isinstance(crit, list):
                        item["acceptance_criteria"] = [str(c).strip() for c in crit if str(c).strip()]
                if u.get("scope_files") is not None and isinstance(u["scope_files"], list):
                    item["scope_files"] = [str(f).strip() for f in u["scope_files"] if str(f).strip()]
                if u.get("priority") is not None:
                    try:
                        item["priority"] = max(1, min(100, int(u["priority"])))
                    except (TypeError, ValueError):
                        pass
                valid_updates.append(item)

        raw_cancels = parsed.get("cancel_tasks") or []
        valid_cancels: list[dict[str, str]] = []
        if isinstance(raw_cancels, list):
            for c in raw_cancels:
                if not isinstance(c, dict) or not str(c.get("id", "")).strip():
                    continue
                reason = str(c.get("reason", "")).strip()
                if not reason:
                    continue  # Require explicit reason to prevent silent/gaming drops
                valid_cancels.append({"id": str(c["id"]).strip(), "reason": reason})

        return {
            "reply": str(parsed.get("reply", "")).strip() or "Processed owner input.",
            "spec_additions": [
                str(x).strip() for x in (parsed.get("spec_additions") or []) if str(x).strip()
            ],
            "tasks": _parse_task_proposals(parsed.get("tasks")),
            "update_tasks": valid_updates,
            "cancel_tasks": valid_cancels,
        }, res
    except (ValueError, TypeError, KeyError) as exc:
        return {
            "reply": f"Could not parse Supervisor JSON ({exc}).",
            "spec_additions": [],
            "tasks": [],
            "update_tasks": [],
            "cancel_tasks": [],
        }, res


def run_implementer(
    *,
    harness: HarnessAdapter,
    cfg: FactoryConfig,
    worktree_path: Path,
    task: Task,
    learnings: str = "",
    git_dir: Path | None = None,
    contracts_doc: str = "",
    experiments_doc: str = "",
    repo_map_doc: str = "",
    remaining_task_tokens: int | None = None,
    max_task_tokens: int | None = None,
    resuming_wip: bool = False,
) -> HarnessResult:
    criteria_md = "\n".join(f"- {c}" for c in task.acceptance_criteria)
    scope_md = ", ".join(task.scope_files) if task.scope_files else "(determine from repo)"
    static_prefix = build_static_repo_prefix(
        cfg=cfg,
        repo_path=worktree_path,
        contracts_doc=contracts_doc,
        repo_map_doc=repo_map_doc,
    )
    static_skills_block, _ = render_static_skills_prefix(worktree_path, cfg, role="implementer")
    prof = get_profile(cfg.project.profile)
    profile_block = (
        f"\nENGINEERING DISCIPLINE RULES ({prof.title} — `{prof.name}`):\n{prof.implementer_guidance}\n"
        if prof.name != "general"
        else ""
    )
    security_block = (
        f"\nSECURITY ENGINEER GUARDRAILS:\n{SECURITY_IMPLEMENTER_GUIDANCE}\n"
        if (cfg.team.security_lens and prof.name != "security")
        else ""
    )
    custom_roles_block = render_matching_roles_block(
        worktree_path, stage="implementer", files=task.scope_files
    )
    workflow_block = render_matching_workflow_block(
        worktree_path, task_title=task.title, task_description=task.description
    )
    dynamic_skills_block, _ = render_dynamic_skills_block(
        worktree_path,
        cfg,
        role="implementer",
        files=task.scope_files,
        text=f"{task.title}\n{task.description}",
    )
    learnings_block = (
        f"\nCurated Repo Learnings:\n{learnings}\n" if learnings else ""
    )
    exp_block = (
        f"\nRECENT EXPERIMENT LEDGER:\n{experiments_doc}\n"
        if experiments_doc
        else ""
    )
    budget_block = ""
    if remaining_task_tokens is not None:
        cap_str = f" / {max_task_tokens:,} max" if max_task_tokens else ""
        budget_block = (
            f"\nRemaining Per-Task Token Budget: ~{remaining_task_tokens:,}{cap_str} tokens "
            "(stay surgical: read only in-scope files, avoid broad scans, run targeted tests first).\n"
        )
    wip_block = ""
    if resuming_wip:
        wip_block = (
            f"\nRESUMING PRIOR WIP BRANCH: Previous attempt edits are already committed in this worktree. "
            f"Run `git diff --stat {cfg.project.base_branch}` (and `git status`) first to inspect existing progress "
            "and apply a surgical fix to the failing items — do NOT rewrite working code from scratch.\n"
        )
    playbook_block = "\n" + _task_kind_playbook(_infer_task_kind(task.title, task.description))
    retry_block = ""
    if task.last_error and not task.last_error.startswith("Environment/config error"):
        header = (
            "OWNER DIRECTION / PREVIOUS QUESTION — FOLLOW THIS DECISION:"
            if "OWNER ANSWER:" in task.last_error
            else "PREVIOUS ATTEMPT FAILED — FIX THESE SPECIFIC ISSUES:"
        )
        retry_block = f"\n\n{header}\n{task.last_error}\n"
    prompt = (
        f"{static_prefix}"
        f"{static_skills_block}"
        f"{profile_block}"
        f"{security_block}"
        "\n=== DYNAMIC SESSION CONTEXT ===\n"
        f"{dynamic_skills_block}"
        f"{custom_roles_block}"
        f"{workflow_block}"
        f"{exp_block}"
        f"{learnings_block}"
        f"{budget_block}"
        f"{wip_block}"
        f"{playbook_block}\n"
        f"Task ID: {task.id}\n"
        f"Title: {task.title}\n"
        f"Description:\n{task.description}\n\n"
        f"Acceptance Criteria:\n{criteria_md}\n\n"
        f"Suggested Scope Files: {scope_md}\n"
        f"{retry_block}"
    )
    return harness.invoke(
        prompt=prompt,
        system_prompt=IMPLEMENTER_SYSTEM_PROMPT,
        cwd=worktree_path,
        read_only=False,
        sandbox_enabled=cfg.sandbox.enabled,
        sandbox_allow_network=cfg.sandbox.allow_network,
        git_dir=git_dir,
    )


def run_conflict_resolver(
    *,
    harness: HarnessAdapter,
    cfg: FactoryConfig,
    worktree_path: Path,
    task: Task,
    base_branch: str,
    conflict_files: list[str],
    conflict_diff: str = "",
    git_dir: Path | None = None,
    remaining_task_tokens: int | None = None,
) -> HarnessResult:
    """Invoke the Implementer surgically to resolve active git merge conflicts inside `worktree_path`."""
    criteria_md = "\n".join(f"- {c}" for c in task.acceptance_criteria)
    files_md = "\n".join(f"- {f}" for f in conflict_files) if conflict_files else "- (see git status)"
    desc_excerpt = (task.description or "").strip()
    if len(desc_excerpt) > 1500:
        desc_excerpt = desc_excerpt[:1497].rstrip() + "..."
    diff_excerpt = (conflict_diff or "").strip()
    if len(diff_excerpt) > 12_000:
        diff_excerpt = diff_excerpt[:12_000].rstrip() + "\n... [CONFLICT DIFF TRUNCATED]"
    budget_line = (
        f"Remaining Per-Task Token Budget: ~{remaining_task_tokens:,} tokens — resolve ONLY the conflicted hunks and stop immediately.\n\n"
        if remaining_task_tokens is not None
        else ""
    )
    diff_block = f"\n=== ACTIVE CONFLICT DIFF ===\n{diff_excerpt}\n" if diff_excerpt else ""
    prompt = (
        f"ACTIVE GIT MERGE CONFLICT IN WORKTREE against `{base_branch}`.\n"
        f"{budget_line}"
        f"Task ID: {task.id}\n"
        f"Title: {task.title}\n"
        f"Task Summary:\n{desc_excerpt}\n\n"
        f"Acceptance Criteria:\n{criteria_md}\n\n"
        f"Conflicted Files ({len(conflict_files)}):\n{files_md}\n"
        f"{diff_block}\n"
        "Instructions:\n"
        "1. Open ONLY the conflicted files listed above and resolve every conflicted hunk, preserving BOTH the latest "
        f"`{base_branch}` changes and this task's acceptance criteria.\n"
        "2. Ensure ZERO `<<<<<<<`, `=======`, or `>>>>>>>` markers remain anywhere.\n"
        "3. Stage resolved files (`git add <file>`). Do NOT run `git commit` or `git merge --abort`.\n"
        "4. Run a fast targeted check/test on the affected files if quick, then stop immediately.\n"
    )
    return harness.invoke(
        prompt=prompt,
        system_prompt=CONFLICT_RESOLVER_SYSTEM_PROMPT,
        cwd=worktree_path,
        read_only=False,
        sandbox_enabled=cfg.sandbox.enabled,
        sandbox_allow_network=cfg.sandbox.allow_network,
        git_dir=git_dir,
    )


def build_blind_judge_prompt(
    *,
    task: Task,
    diff_text: str,
    verification: VerificationReport,
    browser_eval: BrowserEvalReport | None = None,
    metric_eval: MetricEvalReport | None = None,
    design_doc: str = "",
    taste_rubric: str = "",
    contracts_doc: str = "",
    profile_name: str = "general",
    security_lens: bool = False,
    custom_roles_doc: str = "",
    skills_static_doc: str = "",
    skills_dynamic_doc: str = "",
    diff_stat: str = "",
    max_diff_chars: int = 24_000,
) -> str:
    """Construct the strictly context-isolated prompt for the Blind Judge.

    Contains ONLY task spec, raw git diff, deterministic verifier logs, optional
    live browser/screenshot evaluation, and DESIGN.md taste contract — zero
    implementer chat history, reasoning, or self-reported claims.
    """
    criteria_md = "\n".join(f"- {c}" for c in task.acceptance_criteria)
    diff_excerpt = diff_text
    if len(diff_excerpt) > max_diff_chars:
        diff_excerpt = diff_excerpt[:max_diff_chars] + "\n... [DIFF TRUNCATED]"

    check_blocks: list[str] = []
    for c in verification.checks:
        tail_out = c.stdout[-1500:] if c.stdout else ""
        tail_err = c.stderr[-1500:] if c.stderr else ""
        check_blocks.append(
            f"$ {c.command}\nexit_code={c.exit_code} passed={c.passed} ({c.duration_seconds:.2f}s)\n"
            f"stdout:\n{tail_out}\nstderr:\n{tail_err}"
        )

    visual_block = browser_eval.to_prompt_block() if browser_eval is not None else ""
    metric_block = metric_eval.to_prompt_block() if metric_eval is not None else ""
    design_block = f"\n=== DESIGN.md CONTRACT ===\n{design_doc}\n" if design_doc else ""
    contracts_block = f"\n=== SHARED INTEGRATION CONTRACTS ===\n{contracts_doc}\n" if contracts_doc else ""
    prof = get_profile(profile_name)
    profile_rubric_block = (
        f"\n=== DOMAIN AUDIT RUBRIC ({prof.title} — `{prof.name}`) ===\n{prof.judge_rubric}\n"
        if prof.name != "general"
        else ""
    )
    security_rubric_block = (
        f"\n=== SECURITY ENGINEER AUDIT RUBRIC ===\n{SECURITY_JUDGE_RUBRIC}\n"
        if (security_lens and prof.name != "security")
        else ""
    )
    rubric_block = f"\n=== VISUAL & TASTE RUBRIC ===\n{taste_rubric}\n" if (taste_rubric and (visual_block or design_doc)) else ""

    static_header = "".join(
        b
        for b in (
            design_block,
            contracts_block,
            skills_static_doc,
            profile_rubric_block,
            security_rubric_block,
            custom_roles_doc,
            rubric_block,
            skills_dynamic_doc,
        )
        if b
    )

    size_notice_block = (
        "\n=== LARGE REFACTOR / SCOPE NOTICE ===\n"
        + "\n".join(f"- {w}" for w in verification.size_warnings)
        + "\nDo NOT reject this change merely because it is large — it is automatically routed "
        "to a Human PR rather than auto-merged. Focus your audit on cohesion, behavior preservation, "
        "absence of dead code/duplication, and test coverage (you may read files in the worktree if the diff is truncated).\n"
        if verification.size_warnings
        else ""
    )
    diff_stat_block = (
        f"\n=== DIFF STAT SUMMARY (RENAME-AWARE) ===\n{diff_stat}\n"
        if diff_stat
        else ""
    )

    return (
        f"{static_header}"
        f"\n=== TASK SPECIFICATION ===\n"
        f"ID: {task.id}\n"
        f"Title: {task.title}\n"
        f"Description:\n{task.description}\n\n"
        f"Acceptance Criteria:\n{criteria_md}\n\n"
        f"=== DETERMINISTIC VERIFICATION ===\n"
        f"Overall Passed: {verification.passed}\n"
        f"Summary: {verification.summary}\n"
        f"Files Changed ({len(verification.files_changed)}): {', '.join(verification.files_changed)}\n"
        f"Diff Lines: {verification.diff_lines}\n"
        f"Checks:\n{chr(10).join(check_blocks) if check_blocks else '(none)'}\n"
        f"{size_notice_block}"
        f"{visual_block}"
        f"{metric_block}"
        f"{diff_stat_block}\n"
        f"=== RAW GIT DIFF ===\n"
        f"{diff_excerpt}\n\n"
        "Return ONLY the strict JSON verdict."
    )


def run_blind_judge(
    *,
    harness: HarnessAdapter,
    worktree_path: Path,
    task: Task,
    diff_text: str,
    verification: VerificationReport,
    browser_eval: BrowserEvalReport | None = None,
    metric_eval: MetricEvalReport | None = None,
    design_doc: str = "",
    taste_rubric: str = "",
    contracts_doc: str = "",
    profile_name: str = "general",
    security_lens: bool = False,
    custom_roles_doc: str = "",
    diff_stat: str = "",
    cfg: FactoryConfig | None = None,
) -> tuple[JudgeVerdict, HarnessResult]:
    skills_static_doc = ""
    skills_dynamic_doc = ""
    if cfg is not None:
        skills_static_doc, _ = render_static_skills_prefix(worktree_path, cfg, role="judge")
        has_shots = bool(browser_eval and browser_eval.executed and browser_eval.screenshots)
        skills_dynamic_doc, _ = render_dynamic_skills_block(
            worktree_path,
            cfg,
            role="judge",
            files=verification.files_changed,
            text=f"{task.title}\n{task.description}",
            has_screenshots=has_shots,
        )
    prompt = build_blind_judge_prompt(
        task=task,
        diff_text=diff_text,
        verification=verification,
        browser_eval=browser_eval,
        metric_eval=metric_eval,
        design_doc=design_doc,
        taste_rubric=taste_rubric,
        contracts_doc=contracts_doc,
        profile_name=profile_name,
        security_lens=security_lens,
        custom_roles_doc=custom_roles_doc,
        skills_static_doc=skills_static_doc,
        skills_dynamic_doc=skills_dynamic_doc,
        diff_stat=diff_stat,
    )
    res = harness.invoke(
        prompt=prompt,
        system_prompt=BLIND_JUDGE_SYSTEM_PROMPT,
        cwd=worktree_path,
        read_only=True,
    )
    if not res.ok:
        return (
            JudgeVerdict(
                decision=VerdictDecision.REVISE,
                summary=f"Judge invocation failed (exit {res.exit_code}); failing closed.",
                issues=[res.raw_stderr or "Judge process error"],
                confidence=0.0,
                raw_text=res.text,
            ),
            res,
        )

    def _parse_verdict(parsed_obj: Any, raw_text: str) -> JudgeVerdict:
        if not isinstance(parsed_obj, dict):
            raise ValueError("Expected JSON object")
        raw_dec = str(parsed_obj.get("verdict", "")).upper().strip()
        decision = VerdictDecision(raw_dec)
        issues = [str(i) for i in (parsed_obj.get("issues") or []) if str(i).strip()]
        confidence = float(parsed_obj.get("confidence", 0.5))
        summary = str(parsed_obj.get("summary", "")).strip() or f"Judge returned {decision.value}"
        return JudgeVerdict(
            decision=decision,
            summary=summary,
            issues=issues,
            confidence=max(0.0, min(1.0, confidence)),
            raw_text=raw_text,
        )

    try:
        return _parse_verdict(extract_json_block(res.text), res.text), res
    except (ValueError, TypeError, KeyError) as exc:
        # One-shot JSON-repair retry before failing closed
        repaired, repair_res = _repair_json_once(
            harness=harness,
            bad_text=res.text,
            schema_hint='{"verdict": "APPROVE" | "REVISE" | "REJECT", "summary": "...", "issues": ["..."], "confidence": 0.9}',
            cwd=worktree_path,
        )
        if repair_res is not None:
            res.usage.input_tokens += repair_res.usage.input_tokens
            res.usage.output_tokens += repair_res.usage.output_tokens
            res.usage.cost_usd += repair_res.usage.cost_usd
        if repaired is not None:
            try:
                return _parse_verdict(repaired, repair_res.text if repair_res else res.text), res
            except (ValueError, TypeError, KeyError):
                pass
        # Fail closed on malformed judge output
        return (
            JudgeVerdict(
                decision=VerdictDecision.REVISE,
                summary=f"Malformed judge JSON ({exc}); failing closed.",
                issues=["Blind Judge did not return valid verdict JSON."],
                confidence=0.0,
                raw_text=res.text,
            ),
            res,
        )
