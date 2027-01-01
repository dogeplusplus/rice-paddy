# Getting started with Rice Paddy

This guide takes you from a clean macOS or Linux machine to your first verified autonomous task in Rice Paddy.

## 1. Install a coding agent CLI

Rice Paddy orchestrates the coding agent CLIs you already use. Install and sign in to at least one CLI before starting:

- **Claude Code:** install `claude` and verify `claude --version`.
- **OpenAI Codex:** install `codex` and verify `codex --version`.
- **Pi:** install `pi` and verify `pi --version`.
- **OpenCode:** install `opencode` and verify `opencode --version`.
- **Antigravity:** install `agy` and verify `agy --version`.

Install and sign in to the GitHub CLI (`gh auth login`) if you want Rice Paddy to open and sync GitHub pull requests automatically.

## 2. Install Rice Paddy

Choose the installer for your operating system.

### macOS (desktop DMG)

The macOS disk image bundles Rice Paddy as a drag-and-drop desktop application.

1. Download `Rice-Paddy-0.1.0-macOS.dmg` from [GitHub Releases](https://github.com/dogeplusplus/rice-paddy/releases/latest), or build it locally from a clone with `./scripts/build_dmg.sh`.
2. Double-click the `.dmg` file and drag **Rice Paddy.app** into **Applications**.
3. Open **Rice Paddy** from **Applications**.
   If macOS displays an unidentified developer warning for an unsigned build, right-click **Rice Paddy.app**, click **Open**, and click **Open** in the dialog. You only need to do this once.
4. On first launch, Rice Paddy checks for `uv` (the Python runtime manager). If `uv` is not installed, approve the prompt to install it into `~/.local/bin`. Rice Paddy then builds an isolated environment under `~/Library/Application Support/RicePaddy/venv` and opens the desktop window.

### Linux (desktop installer and app menu launcher)

Linux uses a one-command installer that installs `uv` (if missing), installs `rice-paddy` via `uv tool`, and registers a native XDG desktop launcher (`~/.local/share/applications/rice-paddy.desktop`) so **Rice Paddy** appears in your application menu.

```bash
curl -LsSf https://raw.githubusercontent.com/dogeplusplus/rice-paddy/main/scripts/install_linux.sh | bash
```

If you already cloned the repository locally, run `./scripts/install_linux.sh` instead.

After installation, launch **Rice Paddy** from your GNOME, KDE, XFCE, or Wayland app launcher, or run:

```bash
rice-paddy app
```

When `pywebview` and WebKitGTK are installed, Rice Paddy opens in a native desktop window. If they are not installed, `rice-paddy app` opens the desktop workspace automatically in an app-style Chromium or Chrome window (or your default browser) with zero extra setup.

To install optional native WebKitGTK desktop window support on Ubuntu or Debian (using a venv with system GTK bindings enabled):

```bash
sudo apt-get install -y python3-venv python3-gi gir1.2-webkit2-4.1
python3 -m venv --system-site-packages ~/.local/share/rice-paddy-venv
~/.local/share/rice-paddy-venv/bin/pip install pywebview "git+https://github.com/dogeplusplus/rice-paddy.git"
~/.local/share/rice-paddy-venv/bin/rice-paddy app
```

### Headless terminal workflow (macOS and Linux)

If you run on a remote server or prefer the terminal, install the CLI and start the web dashboard directly:

```bash
uv tool install "git+https://github.com/dogeplusplus/rice-paddy.git"
rice-paddy init /path/to/your-repo --goal "Keep the service reliable and well-tested."
rice-paddy doctor --repo /path/to/your-repo
rice-paddy up /path/to/your-repo
```

Open `http://127.0.0.1:8765` in your browser.

## 3. Connect your first repository

When you open Rice Paddy with no repositories registered, the **Add Repository** dialog opens automatically.

1. Click **Browse** (or enter a folder path) and select a Git repository.
2. Confirm the detected **Profile**, **Harness** (your installed CLI), and **Verification Commands** (for example `pytest -q` or `npm test`).
3. Enter a short **Domain Goal** describing what matters most for this codebase.
4. Click **Add & Open**.

Rice Paddy writes `.rice-paddy/config.toml`, appends `.rice-paddy/` to `.gitignore`, measures your baseline tests on clean `HEAD`, and generates the repository's procedural 3D landscape.

## 4. Run your first autonomous cycle

You can drive work from the bottom Supervisor prompt bar or let Scout discover high-leverage tasks automatically.

1. Type a goal into the Supervisor composer at the bottom of the screen (for example `Fix the highest-impact error handling bug and add a regression test`) and press `Enter`.
2. Click **Cycle** in the top bar to run one bounded pass, or click **Start** to run continuously.
3. Watch the pipeline progress through each stage:
   - **Scout-Bot** proposes prioritized, deduplicated tasks when the queue is low.
   - **Plant-Bot** implements a single task inside an isolated `git worktree`.
   - **Conflict Resolver** integrates the latest base branch in-worktree and clears conflicts before verification.
   - **Inspect-Bot** runs your deterministic test and build commands and enforces the test-count floor.
   - **Owl-Judge** reviews the raw diff and logs in a context-isolated session.
   - **Merge Queue** auto-merges small, low-risk diffs or opens a conflict-free GitHub pull request for review.

## 5. Supervise, review, and customize

- **Triage items waiting on you:** Press `C` or click the **Needs You** pill in the top bar to jump straight to open pull requests, agent questions, or blocked tasks.
- **Pause immediately:** Click **Pause** in the top bar to stop active agent subprocesses cleanly, save work in progress, and requeue without burning an attempt.
- **Switch art styles and landscapes:** Use the top-right viewport pill to toggle **Painterly**, **Ukiyo-e**, and **Diorama** looks, cycle all five procedural topologies, or hover **60fps** to inspect live FPS and draw calls.
- **Tune models and quotas:** Open **Crew & Scale** in the left rail to assign different CLIs per role (for example `claude` for implementation and `codex` for review), scale parallel workers, or edit rolling token limits.
- **Use the structured workbench:** Press `1` through `4` to switch between **Paddy** (3D diorama), **Board** (Kanban), **Guide** (auto-generated codebase architecture docs), and **Journal** (event log).

## Troubleshooting

- **macOS says the app cannot be opened:** Right-click `/Applications/Rice Paddy.app`, choose **Open**, and confirm **Open**.
- **Desktop app fails to start:** Read `~/.rice-paddy/desktop.log` for the exact error output.
- **Verification fails with `exit 127` (command not found):** Open **Crew & Scale** or edit `.rice-paddy/config.toml` to use the exact test runner available in your shell, then click **Resume**. Rice Paddy refunds attempts on environment errors so tasks are not wasted.
- **No coding CLI detected:** Verify `which claude codex pi opencode agy` succeeds in a login shell, then restart Rice Paddy so it re-hydrates your `PATH`.
