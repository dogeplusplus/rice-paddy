"""Git worktree isolation, diff inspection, atomic merge, and clean rollback."""

from __future__ import annotations

import hashlib
import os
import platform
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path


def resolve_git_binary() -> str:
    """Resolve a direct native `git` binary, bypassing macOS `/usr/bin/git` xcrun shim bugs.

    When launched from a macOS `.app` bundle via LaunchServices, universal `/usr/bin/git`
    can inherit an `x86_64` arch preference and fail to load arm64-only `libxcrun.dylib`.
    Preferring Homebrew git or CommandLineTools' direct arm64 git avoids xcrun entirely.
    """
    if sys.platform == "darwin":
        for candidate in (
            "/opt/homebrew/bin/git",
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        ):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
    return shutil.which("git") or "git"


class GitError(RuntimeError):
    pass


def _git(repo_path: Path, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        [resolve_git_binary(), *args],
        cwd=repo_path,
        capture_output=True,
        text=True,
        check=False,
    )
    if check and proc.returncode != 0:
        raise GitError(f"git {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc


@dataclass(slots=True)
class WorktreeHandle:
    repo_path: Path
    worktree_path: Path
    branch: str
    base_branch: str
    base_sha: str
    resumed_wip: bool = False


@dataclass(slots=True)
class BaseSyncResult:
    status: str  # "up_to_date" | "merged_clean" | "conflicted" | "failed"
    latest_base_sha: str
    conflict_files: list[str] = field(default_factory=list)
    conflict_diff: str = ""
    pre_merge_sha: str = ""


_CONFLICT_MARKER_RE = re.compile(r"^(?:<{7}(?:\s|$)|>{7}(?:\s|$))", re.MULTILINE)
_CONFLICT_SEP_RE = re.compile(r"^={7}$", re.MULTILINE)
_UNMERGED_STRUCTURAL_CODES = {"DD", "AU", "UD", "UA", "DU"}
_UNMERGED_CONTENT_CODES = {"UU", "AA"}


def is_test_file(path: str) -> bool:
    norm = path.replace("\\", "/").lower()
    name = norm.rsplit("/", 1)[-1]
    if norm.startswith(("tests/", "test/")) or "/tests/" in norm or "/__tests__/" in norm:
        return True
    if name.startswith("test_") or name.endswith(("_test.py", "_test.go", "_test.rs")):
        return True
    if ".test." in name or ".spec." in name:
        return True
    return False


_GENERATED_OR_LOCK_FILES = {
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "bun.lock",
    "uv.lock",
    "poetry.lock",
    "cargo.lock",
    "composer.lock",
    "gemfile.lock",
    "go.sum",
}


def is_generated_or_lock_file(path: str) -> bool:
    norm = path.replace("\\", "/").lower()
    # Handle git -M rename syntax like "old/foo.ts => new/bar.ts" or "{a => b}/lock"
    if " => " in norm:
        norm = norm.split(" => ", 1)[-1].replace("}", "")
    name = norm.rsplit("/", 1)[-1]
    if name in _GENERATED_OR_LOCK_FILES:
        return True
    if name.endswith((".snap", ".min.js", ".min.css", ".map")):
        return True
    return False


_GIT_ADD_EXCLUDES = (
    ":!node_modules",
    ":!.venv",
    ":(exclude,glob)**/node_modules",
    ":(exclude,glob)**/node_modules/**",
    ":(exclude,glob)**/.venv",
    ":(exclude,glob)**/.venv/**",
)


def _is_nextjs_dir(parent: Path) -> bool:
    """Detect Next.js/Turbopack directories where external node_modules symlinks fail."""
    for name in ("next.config.ts", "next.config.mjs", "next.config.js", "next.config.cjs"):
        if (parent / name).is_file():
            return True
    pkg = parent / "package.json"
    if pkg.is_file():
        try:
            text = pkg.read_text(encoding="utf-8", errors="ignore")
            if '"next"' in text:
                return True
        except OSError:
            pass
    return False


def _symlink_local_dep_dirs(repo_path: Path, wt_path: Path) -> None:
    """Attach local dependency dirs (root + 1-level monorepo subdirs) into worktree.

    Uses macOS APFS copy-on-write clonefile (`cp -cR`) for Next.js/Turbopack
    `node_modules` (since Turbopack rejects symlinks pointing outside the worktree
    root) and instant symlinks for everything else.
    """
    candidates: list[Path] = []
    for dep_dir in ("node_modules", ".venv"):
        root_src = repo_path / dep_dir
        if root_src.exists():
            candidates.append(Path(dep_dir))
    # Monorepo support: e.g. frontend/node_modules, backend/.venv
    skip_dirs = {".git", ".rice-paddy", ".factory", "node_modules", ".venv", "__pycache__"}
    try:
        for child in repo_path.iterdir():
            if not child.is_dir() or child.name in skip_dirs:
                continue
            for dep_dir in ("node_modules", ".venv"):
                sub_src = child / dep_dir
                if sub_src.exists() and (wt_path / child.name).is_dir():
                    candidates.append(Path(child.name) / dep_dir)
    except OSError:
        pass

    is_macos = platform.system() == "Darwin"
    for rel in candidates:
        src = repo_path / rel
        dst = wt_path / rel
        if not src.exists() or dst.exists():
            continue
        if rel.name == "node_modules" and is_macos and _is_nextjs_dir(src.parent):
            res = subprocess.run(["cp", "-cR", str(src), str(dst)], capture_output=True, check=False)
            if res.returncode == 0 and dst.exists():
                continue
        try:
            dst.symlink_to(src)
        except OSError:
            pass


class GitWorktreeManager:
    """Manages ephemeral per-task git worktrees so the main branch is never mutated directly."""

    def __init__(self, repo_path: Path, base_branch: str) -> None:
        self.repo_path = repo_path.resolve()
        self.base_branch = base_branch
        repo_key = hashlib.sha256(str(self.repo_path).encode("utf-8")).hexdigest()[:10]
        # Store ephemeral worktrees outside `.factory/` so agents never confuse
        # the worktree path with the protected `.factory/**` directory.
        self.worktrees_root = (
            Path.home() / ".cache" / "rice-paddy" / "worktrees" / f"{self.repo_path.name}-{repo_key}"
        )
        self.worktrees_root.mkdir(parents=True, exist_ok=True)

    def head_sha(self, ref: str = "HEAD") -> str:
        return _git(self.repo_path, ["rev-parse", ref]).stdout.strip()

    def sync_base_branch(self) -> str:
        """Fetch `origin/<base_branch>` and fast-forward local `<base_branch>` when clean.

        Returns the freshest base ref (`origin/<base_branch>` if ahead/diverged, else `<base_branch>`).
        """
        remotes = _git(self.repo_path, ["remote"], check=False).stdout.strip().splitlines()
        if "origin" not in [r.strip() for r in remotes]:
            return self.base_branch
        fetch = _git(self.repo_path, ["fetch", "origin", self.base_branch], check=False)
        if fetch.returncode != 0:
            return self.base_branch
        origin_ref = f"origin/{self.base_branch}"
        if _git(self.repo_path, ["rev-parse", "--verify", origin_ref], check=False).returncode != 0:
            return self.base_branch
        # Fast-forward local base_branch if repo is clean and currently checked out on base_branch
        cur = _git(self.repo_path, ["rev-parse", "--abbrev-ref", "HEAD"], check=False).stdout.strip()
        dirty = _git(self.repo_path, ["status", "--porcelain"], check=False).stdout.strip()
        if cur == self.base_branch and not dirty:
            _git(self.repo_path, ["merge", "--ff-only", origin_ref], check=False)
        # If local base_branch is already >= origin_ref, use local base_branch; else prefer origin_ref
        is_anc = (
            _git(
                self.repo_path,
                ["merge-base", "--is-ancestor", origin_ref, self.base_branch],
                check=False,
            ).returncode
            == 0
        )
        return self.base_branch if is_anc else origin_ref

    def _stage_and_commit_if_needed(
        self,
        wt: WorktreeHandle,
        commit_message: str,
        *,
        check: bool = True,
    ) -> bool:
        """Stage eligible changes and commit ONLY when the index actually has staged diffs.

        Checking `git diff --cached --quiet` instead of `git status --porcelain` guarantees
        that excluded/untracked helper symlinks (`.venv`, `backend/.venv`, `node_modules`)
        never cause `git commit` to crash with `nothing added to commit`.
        """
        _git(wt.worktree_path, ["add", "-A", "--", *_GIT_ADD_EXCLUDES])
        has_staged = (
            _git(wt.worktree_path, ["diff", "--cached", "--quiet"], check=False).returncode != 0
        )
        if not has_staged:
            return False
        _git(
            wt.worktree_path,
            [
                "-c",
                "user.name=Rice Paddy",
                "-c",
                "user.email=rice-paddy@local",
                "commit",
                "-m",
                commit_message,
            ],
            check=check,
        )
        return True

    def abort_base_merge(self, wt: WorktreeHandle, *, reset_to_sha: str = "") -> None:
        """Abort an in-progress merge cleanly, guaranteeing `MERGE_HEAD` is cleared and HEAD is restored."""
        _git(wt.worktree_path, ["merge", "--abort"], check=False)
        still_merging = (
            _git(wt.worktree_path, ["rev-parse", "--verify", "MERGE_HEAD"], check=False).returncode
            == 0
        )
        if still_merging:
            _git(wt.worktree_path, ["merge", "--quit"], check=False)
            target = reset_to_sha or "HEAD"
            _git(wt.worktree_path, ["reset", "--hard", target], check=False)
            return
        if reset_to_sha:
            _git(wt.worktree_path, ["reset", "--hard", reset_to_sha], check=False)

    @staticmethod
    def _parse_diff_check_conflict_files(output: str) -> set[str]:
        files: set[str] = set()
        for line in output.splitlines():
            if "leftover conflict marker" in line.lower():
                fname = line.split(":", 1)[0].strip()
                if fname:
                    files.add(fname)
        return files

    @staticmethod
    def _file_has_conflict_markers(path: Path, *, strict_separator: bool) -> bool:
        try:
            raw = path.read_bytes()
        except OSError:
            return False
        if b"\x00" in raw[:8192]:
            return False
        text = raw.decode("utf-8", errors="ignore")
        if _CONFLICT_MARKER_RE.search(text):
            return True
        if strict_separator and _CONFLICT_SEP_RE.search(text):
            return True
        return False

    def begin_base_merge(
        self,
        wt: WorktreeHandle,
        commit_message: str,
        *,
        keep_conflicts_open: bool = False,
        max_conflict_diff_chars: int = 12_000,
    ) -> BaseSyncResult:
        """Integrate the latest base branch into `wt`, optionally leaving conflicts open for in-worktree resolution."""
        self._stage_and_commit_if_needed(wt, commit_message)
        pre_merge_sha = _git(wt.worktree_path, ["rev-parse", "HEAD"]).stdout.strip()
        latest_ref = self.sync_base_branch()
        latest_sha = self.head_sha(latest_ref)
        already_integrated = (
            _git(
                wt.worktree_path,
                ["merge-base", "--is-ancestor", latest_sha, "HEAD"],
                check=False,
            ).returncode
            == 0
        )
        if already_integrated:
            wt.base_sha = latest_sha
            return BaseSyncResult(
                status="up_to_date",
                latest_base_sha=latest_sha,
                conflict_files=[],
                pre_merge_sha=pre_merge_sha,
            )

        mg = _git(
            wt.worktree_path,
            [
                "-c",
                "user.name=Rice Paddy",
                "-c",
                "user.email=rice-paddy@local",
                "merge",
                "--no-edit",
                latest_sha,
            ],
            check=False,
        )
        if mg.returncode == 0:
            wt.base_sha = latest_sha
            return BaseSyncResult(
                status="merged_clean",
                latest_base_sha=latest_sha,
                conflict_files=[],
                pre_merge_sha=pre_merge_sha,
            )

        unmerged = _git(
            wt.worktree_path,
            ["diff", "--name-only", "--diff-filter=U"],
            check=False,
        ).stdout
        conflicts = [f.strip() for f in unmerged.splitlines() if f.strip()]
        has_merge_head = (
            _git(wt.worktree_path, ["rev-parse", "--verify", "MERGE_HEAD"], check=False).returncode
            == 0
        )
        if not conflicts or not has_merge_head:
            err_detail = (mg.stderr or mg.stdout).strip()
            self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
            return BaseSyncResult(
                status="failed",
                latest_base_sha=latest_sha,
                conflict_files=[f"(merge failed: {err_detail[:160]})"],
                conflict_diff=err_detail[:2000],
                pre_merge_sha=pre_merge_sha,
            )

        diff_out = _git(
            wt.worktree_path,
            ["diff", "--", *conflicts],
            check=False,
        ).stdout
        if max_conflict_diff_chars > 0 and len(diff_out) > max_conflict_diff_chars:
            conflict_diff = (
                diff_out[:max_conflict_diff_chars].rstrip()
                + "\n... [CONFLICT DIFF TRUNCATED]"
            )
        else:
            conflict_diff = diff_out

        if not keep_conflicts_open:
            self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)

        return BaseSyncResult(
            status="conflicted",
            latest_base_sha=latest_sha,
            conflict_files=conflicts,
            conflict_diff=conflict_diff,
            pre_merge_sha=pre_merge_sha,
        )

    def complete_or_abort_base_merge(
        self,
        wt: WorktreeHandle,
        latest_base_sha: str,
        commit_message: str,
        *,
        pre_merge_sha: str = "",
        conflict_files: list[str] | None = None,
    ) -> tuple[bool, list[str]]:
        """Verify zero unmerged paths and zero leftover conflict markers, then commit or cleanly abort."""
        orig_conflicts = set(conflict_files or [])
        porcelain = _git(wt.worktree_path, ["status", "--porcelain"], check=False).stdout
        structural_unmerged: set[str] = set()
        content_unmerged: set[str] = set()
        for line in porcelain.splitlines():
            if len(line) < 4:
                continue
            code = line[:2]
            rel = line[3:].strip()
            if " -> " in rel:
                rel = rel.split(" -> ", 1)[-1].strip()
            if code in _UNMERGED_STRUCTURAL_CODES:
                structural_unmerged.add(rel)
            elif code in _UNMERGED_CONTENT_CODES:
                content_unmerged.add(rel)

        unmerged_out = _git(
            wt.worktree_path,
            ["diff", "--name-only", "--diff-filter=U"],
            check=False,
        ).stdout
        unmerged_paths = {f.strip() for f in unmerged_out.splitlines() if f.strip()}
        content_unmerged |= unmerged_paths - structural_unmerged

        unstaged_mod = {
            f.strip()
            for f in _git(wt.worktree_path, ["diff", "--name-only"], check=False).stdout.splitlines()
            if f.strip()
        }
        staged_mod = {
            f.strip()
            for f in _git(
                wt.worktree_path, ["diff", "--cached", "--name-only", "HEAD"], check=False
            ).stdout.splitlines()
            if f.strip()
        }

        remaining: set[str] = set(structural_unmerged)

        # Run git's own conflict-marker detector on both working tree and index.
        for check_args in (["diff", "--check"], ["diff", "--cached", "--check"]):
            chk = _git(wt.worktree_path, check_args, check=False)
            remaining |= self._parse_diff_check_conflict_files(chk.stdout + "\n" + chk.stderr)

        # Explicitly scan all conflicted/modified/staged files on disk.
        candidates = content_unmerged | unstaged_mod | staged_mod | orig_conflicts
        for rel in candidates:
            fp = wt.worktree_path / rel
            if rel in content_unmerged:
                if not fp.is_file():
                    remaining.add(rel)
                    continue
                try:
                    if b"\x00" in fp.read_bytes()[:8192]:
                        remaining.add(rel)
                        continue
                except OSError:
                    remaining.add(rel)
                    continue
            if fp.is_file() and self._file_has_conflict_markers(
                fp, strict_separator=(rel in content_unmerged or rel in orig_conflicts)
            ):
                remaining.add(rel)

        if remaining:
            self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
            return False, sorted(remaining)

        # Stage eligible resolved files and re-verify zero unmerged paths & zero markers.
        _git(wt.worktree_path, ["add", "-A", "--", *_GIT_ADD_EXCLUDES])
        still_unmerged = [
            f.strip()
            for f in _git(
                wt.worktree_path, ["diff", "--name-only", "--diff-filter=U"], check=False
            ).stdout.splitlines()
            if f.strip()
        ]
        cached_chk = _git(wt.worktree_path, ["diff", "--cached", "--check"], check=False)
        cached_markers = self._parse_diff_check_conflict_files(
            cached_chk.stdout + "\n" + cached_chk.stderr
        )
        post_remaining = sorted(set(still_unmerged) | cached_markers)
        if post_remaining:
            self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
            return False, post_remaining

        has_merge_head = (
            _git(wt.worktree_path, ["rev-parse", "--verify", "MERGE_HEAD"], check=False).returncode
            == 0
        )
        if has_merge_head:
            commit_res = _git(
                wt.worktree_path,
                [
                    "-c",
                    "user.name=Rice Paddy",
                    "-c",
                    "user.email=rice-paddy@local",
                    "commit",
                    "--no-edit",
                ],
                check=False,
            )
            if commit_res.returncode != 0:
                self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
                detail = (commit_res.stderr or commit_res.stdout).strip()[:160]
                return False, [f"(merge commit failed: {detail})"]
        else:
            self._stage_and_commit_if_needed(wt, commit_message)
            is_anc = (
                _git(
                    wt.worktree_path,
                    ["merge-base", "--is-ancestor", latest_base_sha, "HEAD"],
                    check=False,
                ).returncode
                == 0
            )
            if not is_anc:
                self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
                return False, ["(base commit not integrated)"]
            # Guard against a resolver that ran `git add` + `git commit` itself while leaving markers.
            compare_ref = pre_merge_sha or wt.base_sha
            committed_markers: set[str] = set()
            if compare_ref:
                rng_chk = _git(
                    wt.worktree_path,
                    ["diff", "--check", f"{compare_ref}..HEAD"],
                    check=False,
                )
                committed_markers |= self._parse_diff_check_conflict_files(
                    rng_chk.stdout + "\n" + rng_chk.stderr
                )
                changed_in_range = {
                    f.strip()
                    for f in _git(
                        wt.worktree_path,
                        ["diff", "--name-only", f"{compare_ref}..HEAD"],
                        check=False,
                    ).stdout.splitlines()
                    if f.strip()
                }
                for rel in changed_in_range | orig_conflicts:
                    fp = wt.worktree_path / rel
                    if fp.is_file() and self._file_has_conflict_markers(
                        fp, strict_separator=(rel in orig_conflicts)
                    ):
                        committed_markers.add(rel)
            if committed_markers:
                self.abort_base_merge(wt, reset_to_sha=pre_merge_sha)
                return False, sorted(committed_markers)

        wt.base_sha = latest_base_sha
        return True, []

    def sync_worktree_with_base(
        self,
        wt: WorktreeHandle,
        commit_message: str,
    ) -> tuple[bool, list[str], str]:
        """Integrate the latest base branch into `wt` BEFORE opening a PR or merging.

        Returns `(merged_new_base, conflict_files, latest_base_sha)`.
        - If `conflict_files` is non-empty, the merge was cleanly aborted and the caller
          MUST NOT push a conflicting PR (requeue for conflict resolution instead).
        - If `merged_new_base` is True and `conflict_files` is empty, `wt.base_sha` is
          updated and the caller should re-run deterministic verification before pushing.
        """
        res = self.begin_base_merge(wt, commit_message, keep_conflicts_open=False)
        return res.status == "merged_clean", res.conflict_files, res.latest_base_sha

    def is_clean(self) -> bool:
        out = _git(self.repo_path, ["status", "--porcelain"]).stdout.strip()
        # Ignore untracked .rice-paddy/ and legacy .factory/ state directories
        lines = [
            ln
            for ln in out.splitlines()
            if ".rice-paddy/" not in ln and ".factory/" not in ln
        ]
        return len(lines) == 0

    def recent_log(self, count: int = 12) -> str:
        proc = _git(
            self.repo_path,
            ["log", f"-n{count}", "--oneline", "--no-decorate"],
            check=False,
        )
        return proc.stdout.strip()

    def create_worktree(self, task_id: str, attempt: int) -> WorktreeHandle:
        branch = f"factory/{task_id}-a{attempt}"
        wt_path = self.worktrees_root / f"{task_id}-a{attempt}"
        if wt_path.exists():
            self._force_remove_path(wt_path)
        _git(self.repo_path, ["worktree", "prune"], check=False)
        _git(self.repo_path, ["branch", "-D", branch], check=False)

        latest_base_ref = self.sync_base_branch()
        base_sha = self.head_sha(latest_base_ref)
        start_ref = base_sha
        # On retry (attempt > 1), resume from the previous attempt's saved branch if present
        # so the Implementer applies a surgical patch instead of rewriting from scratch.
        if attempt > 1:
            prev_branch = f"factory/{task_id}-a{attempt - 1}"
            chk = _git(self.repo_path, ["rev-parse", "--verify", prev_branch], check=False)
            if chk.returncode == 0:
                start_ref = prev_branch

        _git(self.repo_path, ["worktree", "add", "-B", branch, str(wt_path), start_ref])
        # If resuming a prior WIP branch while main advanced, merge base_sha cleanly into
        # the worktree (or reset to base_sha on conflict) so `diff base_sha` never counts
        # unrelated files merged by other parallel tasks!
        resumed_wip = False
        if start_ref != base_sha:
            anc = _git(wt_path, ["merge-base", "--is-ancestor", base_sha, "HEAD"], check=False)
            if anc.returncode != 0:
                mg = _git(
                    wt_path,
                    [
                        "-c",
                        "user.name=Rice Paddy",
                        "-c",
                        "user.email=rice-paddy@local",
                        "merge",
                        "--no-edit",
                        base_sha,
                    ],
                    check=False,
                )
                if mg.returncode != 0:
                    _git(wt_path, ["merge", "--abort"], check=False)
                    _git(wt_path, ["reset", "--hard", base_sha], check=False)
            wt_head = _git(wt_path, ["rev-parse", "HEAD"], check=False).stdout.strip()
            resumed_wip = bool(wt_head and wt_head != base_sha)
        # Symlink gitignored local dependency dirs (root + 1-level monorepo subdirs) into worktree
        _symlink_local_dep_dirs(self.repo_path, wt_path)
        return WorktreeHandle(
            repo_path=self.repo_path,
            worktree_path=wt_path,
            branch=branch,
            base_branch=self.base_branch,
            base_sha=base_sha,
            resumed_wip=resumed_wip,
        )

    def save_wip_and_cleanup(self, wt: WorktreeHandle) -> None:
        """Commit work-in-progress on the task branch and remove the worktree dir for surgical retry."""
        self._stage_and_commit_if_needed(
            wt,
            f"wip({wt.branch}): save for surgical retry",
            check=False,
        )
        self.cleanup_worktree(wt, delete_branch=False)

    def cleanup_task_branches(self, task_id: str, *, keep_branch: str = "") -> None:
        """Delete temporary factory/<task_id>-a* branches once a task finishes."""
        out = _git(
            self.repo_path,
            ["branch", "--list", f"factory/{task_id}-a*"],
            check=False,
        ).stdout
        for line in out.splitlines():
            br = line.strip().lstrip("* ").strip()
            if br and br != keep_branch:
                _git(self.repo_path, ["branch", "-D", br], check=False)

    def prune_worktrees(self) -> None:
        """Prune stale git worktree administrative files after an unclean exit."""
        _git(self.repo_path, ["worktree", "prune"], check=False)

    def count_prod_diff_lines(self, wt: WorktreeHandle) -> int:
        """Count refactor-friendly production diff lines excluding tests and lockfiles.

        Uses `-M` rename detection so moving/renaming files does not inflate diff counts,
        excludes test files and lockfiles/generated artifacts, and discounts balanced
        code-move refactors by 50% so healthy decompositions are never unfairly penalized.
        """
        numstat = _git(wt.worktree_path, ["diff", "--cached", "-M", "--numstat", wt.base_sha]).stdout
        prod_added = 0
        prod_deleted = 0
        for line in numstat.splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                add_s, del_s, fname = parts[0], parts[1], parts[2]
                if is_test_file(fname) or is_generated_or_lock_file(fname):
                    continue
                if add_s.isdigit():
                    prod_added += int(add_s)
                if del_s.isdigit():
                    prod_deleted += int(del_s)
        moved = min(prod_added, prod_deleted)
        net_delta = abs(prod_added - prod_deleted)
        if moved >= 200 and net_delta <= moved * 0.5:
            return net_delta + int(moved * 0.5)
        return max(prod_added, prod_deleted)

    def diff_stat_summary(self, wt: WorktreeHandle, *, max_lines: int = 80) -> str:
        """Return a concise rename-aware `git diff --stat` summary for Blind Judge review."""
        out = _git(
            wt.worktree_path,
            ["diff", "--cached", "-M", "--stat=100,70", wt.base_sha],
            check=False,
        ).stdout.strip()
        if not out:
            return ""
        lines = out.splitlines()
        if len(lines) > max_lines:
            return "\n".join(lines[: max_lines - 1] + [f"... ({len(lines) - max_lines + 1} more lines)", lines[-1]])
        return out

    def stage_all_and_inspect(self, wt: WorktreeHandle) -> tuple[list[str], int, str]:
        """Stage all changes in the worktree (excluding helper symlinks) and return diff info."""
        _git(wt.worktree_path, ["add", "-A", "--", *_GIT_ADD_EXCLUDES])
        names_out = _git(wt.worktree_path, ["diff", "--cached", "-M", "--name-only", wt.base_sha]).stdout
        files = [f.strip() for f in names_out.splitlines() if f.strip()]

        numstat = _git(wt.worktree_path, ["diff", "--cached", "-M", "--numstat", wt.base_sha]).stdout
        diff_lines = 0
        for line in numstat.splitlines():
            parts = line.split("\t")
            if len(parts) >= 2:
                add_s, del_s = parts[0], parts[1]
                if add_s.isdigit():
                    diff_lines += int(add_s)
                if del_s.isdigit():
                    diff_lines += int(del_s)

        diff_text = _git(wt.worktree_path, ["diff", "--cached", "-M", wt.base_sha]).stdout
        return files, diff_lines, diff_text

    def commit_and_merge(self, wt: WorktreeHandle, commit_message: str) -> str:
        """Commit staged changes in worktree and merge cleanly into base_branch."""
        self._stage_and_commit_if_needed(wt, commit_message)
        commit_sha = _git(wt.worktree_path, ["rev-parse", "HEAD"]).stdout.strip()

        # Ensure base repo is on base_branch and merge
        current = _git(self.repo_path, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
        if current != self.base_branch:
            _git(self.repo_path, ["checkout", self.base_branch])
        mg = _git(
            self.repo_path,
            [
                "-c",
                "user.name=Rice Paddy",
                "-c",
                "user.email=rice-paddy@local",
                "merge",
                "--no-edit",
                wt.branch,
            ],
            check=False,
        )
        if mg.returncode != 0:
            _git(self.repo_path, ["merge", "--abort"], check=False)
            raise GitError(
                f"git merge --no-edit {wt.branch} failed: {mg.stderr.strip() or mg.stdout.strip()}"
            )
        merged_sha = _git(self.repo_path, ["rev-parse", "HEAD"]).stdout.strip()
        self.cleanup_worktree(wt, delete_branch=True)
        return merged_sha or commit_sha

    def commit_for_review(
        self,
        wt: WorktreeHandle,
        commit_message: str,
        *,
        pr_title: str = "",
        pr_body: str = "",
        open_github_pr: bool = True,
    ) -> tuple[str, str]:
        """Commit on the task branch and keep the branch for human review (or open a GitHub PR)."""
        self._stage_and_commit_if_needed(wt, commit_message)
        commit_sha = _git(wt.worktree_path, ["rev-parse", "HEAD"]).stdout.strip()
        review_ref = f"branch:{wt.branch}"

        if open_github_pr and shutil.which("gh"):
            remotes = _git(self.repo_path, ["remote"], check=False).stdout.strip()
            if remotes:
                # Refresh remote-tracking ref (if branch already exists on origin from an open PR)
                # so --force-with-lease has fresh lease metadata when updating a conflict-resolved PR.
                _git(wt.worktree_path, ["fetch", "origin", wt.branch], check=False)
                push = _git(
                    wt.worktree_path,
                    ["push", "--force-with-lease", "-u", "origin", wt.branch],
                    check=False,
                )
                if push.returncode != 0:
                    push = _git(wt.worktree_path, ["push", "-u", "origin", wt.branch], check=False)
                if push.returncode == 0:
                    pr = subprocess.run(
                        [
                            "gh",
                            "pr",
                            "create",
                            "--base",
                            wt.base_branch,
                            "--head",
                            wt.branch,
                            "--title",
                            pr_title or commit_message,
                            "--body",
                            pr_body or commit_message,
                        ],
                        cwd=self.repo_path,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    if pr.returncode == 0 and pr.stdout.strip():
                        review_ref = pr.stdout.strip().splitlines()[-1].strip()
                    else:
                        # If a PR already exists for this branch (e.g. after a retry),
                        # reuse its URL and update title/body so human QA sees fresh context.
                        existing = subprocess.run(
                            ["gh", "pr", "view", wt.branch, "--json", "url", "-q", ".url"],
                            cwd=self.repo_path,
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        existing_url = existing.stdout.strip().splitlines()[-1].strip() if existing.stdout.strip() else ""
                        if existing.returncode == 0 and existing_url.startswith(("http://", "https://")):
                            review_ref = existing_url
                            subprocess.run(
                                [
                                    "gh",
                                    "pr",
                                    "edit",
                                    wt.branch,
                                    "--title",
                                    pr_title or commit_message,
                                    "--body",
                                    pr_body or commit_message,
                                ],
                                cwd=self.repo_path,
                                capture_output=True,
                                text=True,
                                check=False,
                            )

        # Clean up the worktree directory but KEEP the verified branch for human review
        self.cleanup_worktree(wt, delete_branch=False)
        return commit_sha, review_ref

    def cleanup_worktree(self, wt: WorktreeHandle, *, delete_branch: bool = True) -> None:
        _git(self.repo_path, ["worktree", "remove", "--force", str(wt.worktree_path)], check=False)
        if wt.worktree_path.exists():
            self._force_remove_path(wt.worktree_path)
        _git(self.repo_path, ["worktree", "prune"], check=False)
        if delete_branch:
            _git(self.repo_path, ["branch", "-D", wt.branch], check=False)

    @staticmethod
    def _force_remove_path(path: Path) -> None:
        shutil.rmtree(path, ignore_errors=True)
