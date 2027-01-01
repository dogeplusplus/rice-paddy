# Rice Paddy

Rice Paddy is a local, budget-aware autonomous software factory for macOS and Linux. It runs your installed coding agent CLIs inside isolated Git worktrees, verifies every diff with deterministic checks and an isolated reviewer, and visualizes your repositories as a 60fps 3D rice paddy diorama.

![Rice Paddy 3D workspace showing terraced paddies, agents, Harvest Granary, and Swarm Rail](docs/screenshots/paddy-hero.png)

> New to Rice Paddy? Follow the step-by-step [Getting Started Guide](docs/getting-started.md) for macOS (`.dmg`), Linux (desktop installer), and your first autonomous cycle.

## Prerequisites

Install these tools before you start a repository in Rice Paddy:

- **Git** with a repository that has at least one commit (new folders are initialized automatically if you add them from the app).
- **At least one local coding agent CLI** signed in on your machine: Claude Code (`claude`), OpenAI Codex (`codex`), Pi (`pi`), OpenCode (`opencode`), or Antigravity (`agy`).
- **GitHub CLI (`gh`)** (optional, required only if you want Rice Paddy to open and sync GitHub pull requests automatically).

## Install the macOS desktop app (recommended)

Download `Rice-Paddy-0.1.0-macOS.dmg` from [GitHub Releases](https://github.com/dogeplusplus/rice-paddy/releases/latest) (or build it locally with `./scripts/build_dmg.sh`).

1. Open the `.dmg` file and drag **Rice Paddy.app** into **Applications**.
2. Open **Rice Paddy** from **Applications**. If macOS displays a Gatekeeper warning for an unsigned build, right-click **Rice Paddy.app**, select **Open**, and confirm **Open** once.
3. On first launch, Rice Paddy checks for `uv` (the Python environment manager). If `uv` is missing, the app prompts you to install it into `~/.local/bin` and creates an isolated runtime under `~/Library/Application Support/RicePaddy/venv`.
4. Click **+ Add Repo** in the top bar, choose a project folder, select your coding agent CLI, and click **Start**.

## Install on Linux (desktop installer)

Run the Linux installer to set up `uv`, install `rice-paddy`, and register a native desktop application menu entry (`~/.local/share/applications/rice-paddy.desktop`):

```bash
curl -LsSf https://raw.githubusercontent.com/dogeplusplus/rice-paddy/main/scripts/install_linux.sh | bash
```

Open **Rice Paddy** from your desktop launcher or run `rice-paddy app`. If WebKitGTK is not installed, Rice Paddy opens automatically in an app-style Chromium or browser window. See the [Getting Started Guide](docs/getting-started.md) for native WebKitGTK instructions.

## Install the CLI and web dashboard from source

Use `uv` if you prefer running Rice Paddy from the terminal on macOS or Linux.

```bash
git clone https://github.com/dogeplusplus/rice-paddy.git
cd rice-paddy
uv tool install --editable .

# Initialize any git repository (auto-detects stack, test commands, branch, and installed CLI)
rice-paddy init /path/to/your-repo --goal "Keep the API reliable, fast, and well-tested."

# Run baseline checks, seed the test-count floor, and start the daemon plus dashboard
rice-paddy doctor --repo /path/to/your-repo
rice-paddy up /path/to/your-repo
```

Open `http://127.0.0.1:8765` in your browser to inspect live agents, tasks, token budgets, and verification logs.

## Visual workspace

Each repository hashes deterministically to one of five procedural 3D landscapes: **Dragon's-Back Valley**, **Caldera Lotus Amphitheater**, **Emerald Delta Archipelago**, **Twin-Mesa Canyon Terraces**, and **Moon-Bay Coastal Terraces**. You can also switch landscapes or toggle between three zero-recompile art directions (**Sunlit Painterly**, **Ukiyo-e Ink & Gold**, and **Kyoto Ceramic Diorama**) directly from the viewport toolbar.

| Ukiyo-e Ink & Gold art direction | Twin-Mesa Canyon procedural landscape |
| --- | --- |
| ![Ukiyo-e Ink & Gold art direction with Seigaiha wave water](docs/screenshots/art-ukiyoe.png) | ![Twin-Mesa Canyon Terraces topology with arched stone viaduct](docs/screenshots/topology-canyon.png) |

Completed tasks grow the **Golden Harvest Granary** (stacking up to 200 golden rice sheaves), raise a 7-story **Harvest Pagoda** every 5 merges, and release floating lotus lanterns onto the water every 3 merges. Switch to **Board**, **Guide**, or **Journal** in the top bar to manage tickets, read the auto-generated codebase guide, or inspect structured run logs.

![Rice Paddy Task Board showing Queued, Active, Review, Failed, and Shipped columns](docs/screenshots/workbench-board.png)

## How the autonomous pipeline works

Every task runs in its own ephemeral `git worktree` under `.rice-paddy/worktrees/<task>-a<n>`. Rice Paddy never edits your working tree directly.

1. **Scout (read-only agent):** When queued tasks drop below `min_backlog`, Scout reads open GitHub issues, external backlog items, recurring failure hotspots, unwired modules, and `SPEC.md` to propose up to three deduplicated, prioritized tasks.
2. **Implementer (worktree agent):** Implements one task inside an isolated worktree branch using a bounded static repository map, remaining per-task token budget, and surgical WIP resume on retries.
3. **In-worktree conflict resolver:** Before verification and again before merge, Rice Paddy merges the latest base branch into the worktree. If conflicts occur, a focused resolver resolves the hunks in place and verifies zero unmerged paths and zero conflict markers before continuing.
4. **Deterministic verifier (zero LLM):** Checks non-empty diffs, protected paths (`.rice-paddy/**`, `.github/workflows/**`, `.env*`), configured build and test commands, and a monotonic test-count floor so tests cannot be deleted to pass.
5. **Blind Judge (context-isolated read-only agent):** Evaluates only the task criteria, raw `git diff`, verifier logs, and optional Playwright screenshots or metric benchmarks in a fresh ephemeral session.
6. **Serialized merge queue and tiered PR gate:** Approved changes enter a single-thread merge queue. Small, low-risk, high-confidence diffs auto-merge to `base_branch`. Larger refactors or edits touching `pr_required_paths` push a conflict-free branch and open a GitHub pull request (`awaiting_review`), which syncs back to **Shipped** automatically once merged.

## Guardrails and extensibility

- **Token quota and host resource pacing:** Tracks rolling window token spend, request counts, and daily cost in SQLite. At 80% utilization, Rice Paddy downgrades first-attempt runs to `economy_model` and pauses low-priority scouting. When host RAM reaches 85%, parallel workers scale down to 1 automatically.
- **Typed failure policies and startup reconciliation:** Classifies rate limits, user pauses, environment setup errors, merge conflicts, and test failures in one policy table (`src/rice_paddy/failures.py`) so infrastructure errors refund attempts without tripping the circuit breaker. On startup, `reconcile_startup_state` cleans stale `in_progress` rows, orphaned worktrees, and lingering `MERGE_HEAD` states under `orchestrator.lock`.
- **Built-in Agent Skills (`SKILL.md`):** Ships role-specific engineering skills (`root-cause-discipline`, `prove-it-works`, `laziness-and-focus`, `blast-radius-check`, `model-the-domain`, `encode-lessons-structurally`, and more) and lets you add repo-local or third-party skills with `rice-paddy skills add`.
- **Pluggable backlog adapters:** Drop executable scripts at `.rice-paddy/adapters/backlog-sync` and `.rice-paddy/adapters/backlog-done` to feed Linear, Jira, or custom JSON tickets into Scout (or auto-enqueue them) and notify your tracker when tasks merge.
- **Optional macOS write sandbox:** Set `[sandbox] enabled = true` in `.rice-paddy/config.toml` to confine Implementer file writes to the active worktree with `sandbox-exec`.

## Mix coding CLIs and tune scaling

Edit `.rice-paddy/config.toml` inside any target repository, or change models and worker counts live from **Crew & Scale** in the UI.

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

## Build the macOS DMG locally

Run the packaging script on macOS 13 or later (requires `uv` and macOS `hdiutil`):

```bash
./scripts/build_dmg.sh
```

The verified disk image is written to `dist/Rice-Paddy-0.1.0-macOS.dmg`. You can also invoke `uv run --extra desktop python -m rice_paddy.cli app dmg --out dist` directly.

## CLI reference

- `rice-paddy app` opens the Rice Paddy desktop app (native window on macOS, native window or app-mode browser on Linux).
- `rice-paddy app install [--standalone]` installs `Rice Paddy.app` on macOS or a desktop launcher entry on Linux.
- `rice-paddy app dmg [--out dist]` builds and verifies a portable macOS `.dmg` installer.
- `rice-paddy init <repo>` detects your stack and initializes `.rice-paddy/config.toml` and SQLite state.
- `rice-paddy doctor --repo <repo>` checks Git cleanliness, installed CLIs, stale state, and baseline tests.
- `rice-paddy check --repo <repo>` audits repository readiness for autonomous runs.
- `rice-paddy up <repo>` starts both the background daemon and the web dashboard on port `8765`.
- `rice-paddy dashboard --repo <repo>` runs only the web dashboard.
- `rice-paddy run --repo <repo> --cycles 3` executes N bounded cycles and prints JSON results.
- `rice-paddy daemon --repo <repo>` runs continuous budget-aware cycles.
- `rice-paddy ask "Message" --repo <repo>` sends a prompt to the Supervisor intake agent.
- `rice-paddy enqueue "Title" --repo <repo> -c "Criterion 1" -p 90` queues a manual task.
- `rice-paddy skills list | init | add | equip` manages role skills.
- `rice-paddy status | pause | resume | reset --repo <repo>` inspects or controls factory state.

## License

Apache License 2.0. See [LICENSE](LICENSE).
