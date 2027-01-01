# Rice Paddy Operator Playbook

How to onboard, configure, and run `rice-paddy` effectively across **Web**, **AI Research**, **ML Engineering**, **Kernel Writing**, **Data Engineering**, **MLOps**, and **Infrastructure Engineering**.

---

## 1. Quickstart for a New Repository (10-Minute Setup)

```bash
# 1. Inspect available discipline profiles
rice-paddy profiles

# 2. Initialize with the right engineering profile (or --profile auto)
rice-paddy init /path/to/repo --profile ai-research   # or: kernel, ml-eng, data-eng, mlops, infra, web

# 3. Verify git cleanliness, CLI harnesses, and baseline test ratchet
rice-paddy doctor --repo /path/to/repo

# 4. Launch daemon + monitoring dashboard
rice-paddy up /path/to/repo --port 8765
```

---

## 2. The 4 High-Leverage Artifacts to Seed Before Pressing Start

Autonomous agents perform dramatically better when you give them **externalized truth** rather than long chat prompts:

1. **`SPEC.md` (What "Done" Means)**
   - 1–2 pages of non-negotiable product/system requirements, target architecture, and explicit out-of-scope items.
   - Automatically injected into Scout, Supervisor, and Implementer.
2. **`.rice-paddy/contracts.md` (Shared Integration Invariants)**
   - List exact ports, API routes, tensor shapes/dtypes, table schemas, storage keys, or CLI flags that multiple modules share.
   - Prevents parallel workers from drifting on integration boundaries (e.g. server on `:8080` vs proxy on `:8788`).
3. **P0 Milestones (`rice-paddy milestone add "..." --priority P0`)**
   - While any P0 milestone is open, Scout is **hard-gated** from proposing cosmetic busywork or internal file-splitting refactors — every task must ship or unblock a P0 slice.
4. **External Holdout Gate (Outside Agent Reach)**
   - **Web:** `[visual] enabled = true` + `.rice-paddy/scenarios/*.json` (Playwright screenshots + HTTP 5xx gate + `DESIGN.md`).
   - **AI Research / ML / Kernels:** `[metrics] enabled = true` (command + `metric_name` + `direction` + `require_improvement` / `max_regression_pct`), plus `protected_paths` covering your eval harness / reference implementation so agents can never hack the metric.
   - **Data / MLOps / Infra:** Deterministic schema/idempotency tests, `terraform validate` / `tflint` / `kubeconform`, and `merge.strategy = "pr_only"` so nothing ever auto-applies to live environments.

---

## 3. Discipline-by-Discipline Setup Guide

| Profile | Verification Gate | Metric / Visual Gate | Parallelism | Merge Strategy |
|---|---|---|---|---|
| `ai-research` | Unit/seed determinism tests (`pytest`) | `[metrics]` `val_loss` (`min`, `require_improvement = true`), `.rice-paddy/experiments.md` | `1` worker (clean GPU) | `tiered` (eval/data PR-gated) |
| `kernel` | Numerical parity (`allclose` across odd shapes/strides) | `[metrics]` `latency_ms` (`min`) or `tflops` (`max`), `serialize_execution = true` | `1` worker (clean GPU timing) | `tiered` (reference/bench PR-gated) |
| `ml-eng` | Shape/dtype/checkpoint/pipeline tests | `[metrics]` `tokens_per_sec` (`max`, `max_regression_pct = 2.0`) | `1`–`2` workers | `tiered` |
| `data-eng` | Schema, idempotency, null/dup, dbt/DuckDB tests | Optional row-count / query-latency `[metrics]` | `2`–`3` workers | `tiered` (migrations/marts PR-gated) |
| `mlops` | Serving contract tests, healthcheck, container lint | Optional p95 latency `[metrics]` | `2` workers | `tiered` (Docker/K8s/Helm PR-gated) |
| `infra` | `terraform validate`, `tflint`, `checkov`, `kubeconform` (dry-run only) | None (policy/lint) | `2` workers | **`pr_only`** (never auto-apply!) |
| `web` | `typecheck`, `test`, `build` | `[visual]` Playwright + `DESIGN.md` + HTTP 5xx gate | `2`–`4` workers | `tiered` |

### Example `[metrics]` block for AI Research or Kernel Writing

```toml
[metrics]
enabled = true
command = "uv run python bench_kernel.py --json"
metric_name = "latency_ms"
direction = "min"
max_regression_pct = 0.0
require_improvement = true
timeout_seconds = 300
serialize_execution = true
```

Your benchmark script only needs to print either a JSON line (`{"latency_ms": 0.412}`) or `latency_ms=0.412` to stdout. Every run is logged into `.rice-paddy/experiments.md` (`KEPT` / `DISCARDED`) and fed back to Scout and Implementer so they hill-climb instead of repeating dead ends.

---

## 4. Operating Habits That Separate Great Runs from Wasted Tokens

- **Do 0 → 0.5 yourself (or with a focused session), then let the rice-paddy run 0.5 → 1.0+:** Give the factory a working skeleton, a real test runner, and one passing end-to-end smoke test before turning on autonomous scouting.
- **Keep tasks bounded & non-overlapping:** Specify `scope_files` when enqueuing parallel work so 2–4 workers never fight over the same file.
- **Review PRs promptly:** Scout automatically applies backpressure at `awaiting_review >= 3` so workers don't plan against a stale `main`.
- **Use the Supervisor Composer for course corrections:** Queue natural-language directives in the dashboard composer (non-blocking FIFO queue) whenever you spot a real bug or priority shift — it translates them into prioritized, verified tasks.
- **Never weaken the gate to make a task pass:** If a task fails Blind Judge or metric ratchet, either give targeted retry feedback or inspect why the harness/contract was ambiguous, and tighten `.rice-paddy/contracts.md`.
