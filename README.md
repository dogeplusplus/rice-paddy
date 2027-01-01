# Rice Paddy

Rice Paddy runs your local coding CLIs in isolated Git worktrees and verifies every diff with deterministic checks and a blind reviewer. It renders your repositories as a 60fps 3D rice paddy where tasks, tests, and merges happen in real time.

![Rice Paddy 3D workspace with terraced paddies, agents, Harvest Granary, and Swarm Rail](docs/screenshots/paddy-hero.png)

## Install

Download `Rice-Paddy-0.1.0-macOS.dmg` from [GitHub Releases](https://github.com/dogeplusplus/rice-paddy/releases/latest) on macOS, or run the one-line Linux desktop installer:

```bash
curl -LsSf https://raw.githubusercontent.com/dogeplusplus/rice-paddy/main/scripts/install_linux.sh | bash
```

You need Git and at least one signed-in coding CLI (`claude`, `codex`, `pi`, `opencode`, or `agy`). Install `gh` if you want automatic GitHub pull requests. Read the [Getting Started Guide](docs/getting-started.md) for macOS Gatekeeper steps, native Linux WebKitGTK setup, and source installation.

## How it works

Every task runs in its own `git worktree` under `~/.cache/rice-paddy/worktrees/`. Rice Paddy never edits your working tree directly.

1. **Scout** reads open issues, failure hotspots, and `SPEC.md` when the queue drops below `min_backlog`, then proposes up to three prioritized tasks.
2. **Implementer** builds one task inside an isolated worktree branch within a per-task token budget and resumes work in progress on retries.
3. **Conflict resolver** merges the latest base branch into the worktree before verification and merge, then resolves any conflict hunks in place.
4. **Verifier** runs configured build and test commands without an LLM, blocks edits to protected paths, and enforces a monotonic test-count floor.
5. **Blind judge** reviews the task criteria, raw `git diff`, verifier logs, and optional screenshots or benchmarks in a fresh read-only session.
6. **Merge queue** auto-merges small, high-confidence diffs to `base_branch`, or opens a conflict-free GitHub pull request for larger changes and `pr_required_paths`.

## Views and workspace

Each repository maps deterministically to one of five procedural 3D terrains and switches between three art styles (**Sunlit Painterly**, **Ukiyo-e Ink & Gold**, and **Kyoto Ceramic Diorama**) with no reload.

| Ukiyo-e Ink & Gold art style | Twin-Mesa Canyon procedural terrain |
| --- | --- |
| ![Ukiyo-e Ink & Gold art style with Seigaiha wave water](docs/screenshots/art-ukiyoe.png) | ![Twin-Mesa Canyon Terraces terrain with arched stone viaduct](docs/screenshots/topology-canyon.png) |

Switch between **Paddy**, **Board**, **Guide**, and **Journal** in the top bar to watch live agents, manage tickets, read generated codebase docs, or inspect run logs.

![Rice Paddy Task Board with Queued, Active, Review, Failed, and Shipped columns](docs/screenshots/workbench-board.png)

## Guardrails

- **Worktree and diff boundaries.** Agents run in ephemeral worktrees and cannot modify protected paths (such as `.rice-paddy/**`, `.github/workflows/**`, and `.env*`) or reduce passing test counts. Enable `[sandbox]` on macOS to confine writes with `sandbox-exec`.
- **Rolling token and RAM throttling.** SQLite tracks window token spend, switches first attempts to `economy_model` at 80% quota, and drops parallel workers to 1 when host RAM reaches 85%.
- **Built-in role skills.** Rice Paddy ships editable `SKILL.md` guides per role (`root-cause-discipline`, `prove-it-works`, `blast-radius-check`) and installs custom skills through `rice-paddy skills add`.
- **Pluggable backlog adapters.** Executable `.rice-paddy/adapters/backlog-sync` and `.rice-paddy/adapters/backlog-done` scripts connect external trackers such as Linear or Jira.

## Docs

- [Getting Started Guide](docs/getting-started.md) covers macOS and Linux installation, repository onboarding, and your first cycle.
- [Operator Playbook](docs/PLAYBOOK.md) covers discipline profiles, `SPEC.md`, `P0` milestones, and metric or visual holdout gates.
- [CLI and Configuration Reference](docs/reference.md) lists all CLI commands, `.rice-paddy/config.toml` scaling options, and local macOS DMG builds.

## License

Apache License 2.0. See [LICENSE](LICENSE).
