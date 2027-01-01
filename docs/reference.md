# Rice Paddy reference

This reference covers the Rice Paddy CLI, `.rice-paddy/config.toml` settings, backlog adapters, and local macOS DMG builds. Every command accepts either `rice-paddy` or the short alias `paddy`.

## CLI commands

### Desktop app and dashboard

| Command | Description |
| --- | --- |
| `rice-paddy app [launch] [--repo <repo>] [--port <port>]` | Open the desktop app. Uses port `8765` by default. |
| `rice-paddy app install [--dir <dir>] [--standalone]` | Install `Rice Paddy.app` on macOS or a desktop menu entry on Linux. Pass `--standalone` to bundle a portable macOS app. |
| `rice-paddy app update` | Update a live-linked macOS desktop app installation. |
| `rice-paddy app dmg [--out <dir>]` | Build and verify a macOS `.dmg` installer. Writes to `dist/` by default. |
| `rice-paddy up [repo] [--host <host>] [--port <port>] [--no-daemon]` | Start the background daemon and web dashboard. Defaults to `127.0.0.1:8765`. |
| `rice-paddy dashboard [--repo <repo>] [--host <host>] [--port <port>]` | Run only the web dashboard. |

### Repository setup and audits

| Command | Description |
| --- | --- |
| `rice-paddy init [repo] [--profile <name>] [--harness <cli>] [--judge-harness <cli>] [--goal <text>] [--check <cmd>] [--force]` | Detect the stack and write `.rice-paddy/config.toml` and SQLite state. Repeat `--check` for multiple verification commands. |
| `rice-paddy profiles` | List built-in engineering discipline profiles. |
| `rice-paddy doctor [--repo <repo>]` | Check Git cleanliness, installed coding CLIs, stale state, and baseline tests. |
| `rice-paddy check [--repo <repo>] [--run] [--json]` | Run the eight-row readiness audit. Pass `--run` to execute checks in a clean `HEAD` worktree. |

### Tasks, milestones, and execution

| Command | Description |
| --- | --- |
| `rice-paddy run [--repo <repo>] [--cycles <n>]` | Run `n` bounded cycles (default `1`) and print JSON results. |
| `rice-paddy daemon [--repo <repo>]` | Run continuous budget-aware cycles until interrupted. |
| `rice-paddy ask <message> [--repo <repo>]` | Send a prompt to the Supervisor intake agent to queue tasks or update `SPEC.md`. |
| `rice-paddy enqueue <title> [--repo <repo>] [-d <desc>] [-c <criterion>] [--contract <cmd>] [-s <file>] [-p <1-100>] [--allow-duplicate]` | Queue a manual task with default priority `80`. Repeat `-c`, `--contract`, and `-s` as needed. |
| `rice-paddy answer <task_id> <answer> [--repo <repo>]` | Answer an `awaiting_answer` task question and re-queue the task. |
| `rice-paddy retry <task_id> [-f <feedback>] [--repo <repo>]` | Send a failed or `awaiting_review` task back to Implementer and reset its attempt count. |
| `rice-paddy milestone list [--repo <repo>]` | List milestones and statuses. |
| `rice-paddy milestone add <title> [--priority <P0, P1, P2>] [-c <criterion>] [--scenario <file>] [--repo <repo>]` | Add a milestone that gates Scout. Defaults to `P0`. |
| `rice-paddy milestone done <milestone_id> [--repo <repo>]` | Mark a milestone complete. |
| `rice-paddy scale [--repo <repo>] [--preset <lean, fast, turbo>] [-w <1-6>] [-r <1-2>]` | Set parallel worker count (`1` to `6`) and Blind Judge count (`1` or `2`). Presets map to `lean` (1 worker, 1 judge), `fast` (2, 1), and `turbo` (3, 2). |

### Skills and factory controls

| Command | Description |
| --- | --- |
| `rice-paddy skills list [--repo <repo>] [--json]` | List discovered `SKILL.md` skills and role bindings. |
| `rice-paddy skills init [--repo <repo>]` | Create starter `design-principles` and `project-goals` skill files in the repository. |
| `rice-paddy skills add <source> [--role <role>] [--global] [--repo <repo>]` | Install skills from a local path or Git URL. Pass `--global` to install into `~/.rice-paddy/skills`. |
| `rice-paddy skills equip <slug> --role <role> [--remove] [--repo <repo>]` | Equip or remove a skill on `supervisor`, `scout`, `implementer`, `judge`, or `verifier`. |
| `rice-paddy status [--repo <repo>]` | Print JSON factory state and rolling budget usage. |
| `rice-paddy pause [--repo <repo>]` | Pause the factory. |
| `rice-paddy resume [--repo <repo>]` | Resume the factory and clear cooldown state. |
| `rice-paddy reset [--repo <repo>]` | Reset the circuit breaker, consecutive failure count, and cooldown state. |

## Repository configuration

Rice Paddy stores per-repository settings in `.rice-paddy/config.toml`. You can edit this file directly or adjust models and worker counts live from **Crew & Team Scale** in the UI.

### Team scaling and coding CLIs

Configure parallel workers, reviewer count, and per-role coding CLIs under `[team]`:

```toml
[team]
parallel_workers = 2
judge_reviewers = 1

[team.implementer]
harness = "claude"
model = "sonnet"

[team.judge]
harness = "codex"
model = ""
```

Valid values for the `harness` key are `claude`, `codex`, `pi`, `opencode`, `agy`, and `mock`. Leave `model` empty to use that coding CLI's default model.

### macOS write sandbox

Enable `[sandbox]` on macOS to wrap Implementer commands in `sandbox-exec` and confine file writes to the active worktree:

```toml
[sandbox]
enabled = true
allow_network = true
```

### Default thresholds and guardrails

| Setting | Default | Behavior |
| --- | --- | --- |
| `budget.soft_throttle_ratio` | `0.80` | At 80% window quota, caps parallel workers to `1`, pauses Scout replenishment, and switches first attempts to `economy_model` when configured. |
| Host RAM throttle | `85%` | Scales parallel workers down to `1` when host memory reaches 85%. |
| `verification.protected_paths` | `.rice-paddy/**`, `.factory/**`, `.git/**`, `.github/workflows/**`, `.env*` | Fails verification if an agent edits any matching path. |
| `merge.strategy` | `tiered` | Auto-merges diffs of up to `500` lines and `12` files with at least `0.80` judge confidence. Opens a pull request for larger diffs or `pr_required_paths`. |

### Backlog adapters and failure recovery

- **Backlog adapters.** Add executable scripts at `.rice-paddy/adapters/backlog-sync` and `.rice-paddy/adapters/backlog-done` to pull tickets from Linear, Jira, or custom JSON sources and notify your tracker after merges.
- **Typed failure policies.** `src/rice_paddy/failures.py` classifies rate limits, user pauses, environment setup errors, merge conflicts, and test failures in one policy table so infrastructure errors refund attempts without opening the circuit breaker.
- **Startup reconciliation.** On startup, `reconcile_startup_state` cleans stale `in_progress` rows, orphaned worktrees, and lingering `MERGE_HEAD` states under `orchestrator.lock`.

## Build the macOS DMG locally

Building a local disk image requires macOS 13 or later, `uv`, and macOS `hdiutil`. Run the packaging script from the repository root:

```bash
./scripts/build_dmg.sh
```

The script writes the verified disk image to `dist/Rice-Paddy-0.1.0-macOS.dmg`. You can also invoke the CLI directly:

```bash
uv run --extra desktop python -m rice_paddy.cli app dmg --out dist
```
