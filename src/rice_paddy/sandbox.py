"""OS-level write-confinement sandbox for macOS (sandbox-exec)."""

from __future__ import annotations

import platform
import shutil
from pathlib import Path


def _escape_sbpl(path: str) -> str:
    return path.replace("\\", "\\\\").replace('"', '\\"')


def build_macos_sandbox_profile(
    worktree_path: Path,
    *,
    allow_network: bool = True,
    extra_writable: list[Path] | None = None,
) -> str:
    """Generate a Seatbelt (.sb) profile confining file writes to the task worktree & temp/cache dirs."""
    wt = _escape_sbpl(str(worktree_path.resolve()))
    home = Path.home()
    writable_dirs = [
        wt,
        "/tmp",
        "/private/tmp",
        _escape_sbpl(str(home / ".cache")),
        _escape_sbpl(str(home / ".pi")),
        _escape_sbpl(str(home / ".claude")),
        _escape_sbpl(str(home / ".codex")),
        _escape_sbpl(str(home / ".opencode")),
        _escape_sbpl(str(home / ".local" / "share")),
    ]
    for extra in extra_writable or []:
        writable_dirs.append(_escape_sbpl(str(extra.resolve())))

    write_rules = "\n".join(f'  (subpath "{d}")' for d in dict.fromkeys(writable_dirs))
    net_rule = "(allow network*)" if allow_network else "(deny network-outbound)"

    return (
        "(version 1)\n"
        "(allow default)\n"
        "(deny file-write*)\n"
        "(allow file-write*\n"
        '  (literal "/dev/null")\n'
        '  (literal "/dev/tty")\n'
        f"{write_rules}\n"
        ")\n"
        f"{net_rule}\n"
    )


def wrap_command_with_sandbox(
    cmd: list[str],
    *,
    worktree_path: Path,
    enabled: bool,
    allow_network: bool = True,
    git_dir: Path | None = None,
) -> list[str]:
    """Wrap a CLI command in macOS `sandbox-exec` when enabled and available."""
    if not enabled:
        return cmd
    if platform.system() != "Darwin" or not shutil.which("sandbox-exec"):
        return cmd
    extra = [git_dir] if git_dir is not None else []
    profile = build_macos_sandbox_profile(
        worktree_path, allow_network=allow_network, extra_writable=extra
    )
    return ["sandbox-exec", "-p", profile, *cmd]
