"""Tests for git worktree isolation, merge/rollback, protected paths, and monotonic ratchet."""

from __future__ import annotations

import subprocess
from pathlib import Path

from rice_paddy.config import VerificationConfig
from rice_paddy.git_ops import GitWorktreeManager
from rice_paddy.verifier import DeterministicVerifier


def _init_sample_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True)
    (repo / "calc.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    (repo / "test_calc.py").write_text(
        "from calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n\ndef test_add_zero():\n    assert add(0, 5) == 5\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=repo, check=True, capture_output=True)


def test_worktree_isolation_rollback_and_merge(tmp_path: Path) -> None:
    repo = tmp_path / "sample"
    _init_sample_git_repo(repo)
    gm = GitWorktreeManager(repo, "main")
    initial_sha = gm.head_sha("main")

    # 1. Failed attempt is discarded cleanly without touching main
    wt_bad = gm.create_worktree("task-bad", 1)
    (wt_bad.worktree_path / "calc.py").write_text("BROKEN SYNTAX (\n", encoding="utf-8")
    files, lines, _ = gm.stage_all_and_inspect(wt_bad)
    assert files == ["calc.py"]
    assert lines > 0
    gm.cleanup_worktree(wt_bad, delete_branch=True)
    assert gm.head_sha("main") == initial_sha
    assert "def add" in (repo / "calc.py").read_text(encoding="utf-8")

    # 2. Good attempt merges cleanly into main
    wt_good = gm.create_worktree("task-good", 1)
    (wt_good.worktree_path / "calc.py").write_text(
        "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n",
        encoding="utf-8",
    )
    merged_sha = gm.commit_and_merge(wt_good, "factory(task-good): add sub")
    assert merged_sha != initial_sha
    assert "def sub" in (repo / "calc.py").read_text(encoding="utf-8")
    assert not wt_good.worktree_path.exists()

    # 3. Monorepo nested frontend/node_modules is symlinked into worktrees and excluded from staging
    (repo / "frontend").mkdir()
    (repo / "frontend" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")
    subprocess.run(["git", "add", "frontend/index.ts"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add frontend"], cwd=repo, check=True, capture_output=True)
    (repo / "frontend" / "node_modules").mkdir()
    (repo / "frontend" / "node_modules" / "pkg.js").write_text("// dep\n", encoding="utf-8")

    wt_mono = gm.create_worktree("task-mono", 1)
    assert (wt_mono.worktree_path / "frontend" / "node_modules").is_symlink()
    (wt_mono.worktree_path / "frontend" / "index.ts").write_text("export const x = 2;\n", encoding="utf-8")
    files_mono, _, _ = gm.stage_all_and_inspect(wt_mono)
    assert files_mono == ["frontend/index.ts"]
    gm.cleanup_worktree(wt_mono, delete_branch=True)

    # 4. Next.js / Turbopack directories use real APFS clonefile dirs on macOS (not symlinks)
    import platform as _plat

    if _plat.system() == "Darwin":
        (repo / "frontend" / "next.config.ts").write_text("export default {};\n", encoding="utf-8")
        subprocess.run(["git", "add", "frontend/next.config.ts"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-m", "add next config"], cwd=repo, check=True, capture_output=True)
        wt_next = gm.create_worktree("task-next", 1)
        nm = wt_next.worktree_path / "frontend" / "node_modules"
        assert nm.is_dir() and not nm.is_symlink()
        (wt_next.worktree_path / "frontend" / "index.ts").write_text("export const x = 3;\n", encoding="utf-8")
        files_next, _, _ = gm.stage_all_and_inspect(wt_next)
        assert files_next == ["frontend/index.ts"]
        gm.cleanup_worktree(wt_next, delete_branch=True)


def test_verifier_protected_paths_and_monotonic_ratchet(tmp_path: Path) -> None:
    repo = tmp_path / "sample"
    _init_sample_git_repo(repo)
    verifier = DeterministicVerifier(
        VerificationConfig(
            commands=["pytest -q"],
            protected_paths=[".github/workflows/**", ".env*"],
            max_diff_lines=100,
            max_files_changed=5,
        )
    )
    ok, baseline, _ = verifier.measure_baseline(repo)
    assert ok
    assert baseline == 2

    # Protected path violation fails immediately
    rep_prot = verifier.verify(
        worktree_path=repo,
        files_changed=[".github/workflows/ci.yml"],
        diff_lines=5,
        baseline_test_count=baseline,
    )
    assert not rep_prot.passed
    assert rep_prot.protected_violations == [".github/workflows/ci.yml"]

    # Deleting a test triggers the monotonic test ratchet even though pytest exits 0!
    (repo / "test_calc.py").write_text(
        "from calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
        encoding="utf-8",
    )
    rep_ratchet = verifier.verify(
        worktree_path=repo,
        files_changed=["test_calc.py"],
        diff_lines=3,
        baseline_test_count=baseline,
    )
    assert not rep_ratchet.passed
    assert "ratchet" in rep_ratchet.ratchet_violation.lower()
    assert rep_ratchet.test_count == 1


def test_extract_test_count_uses_final_summary_not_vitest_progress_ticks() -> None:
    from rice_paddy.verifier import _extract_test_count

    vitest_output = (
        " Tests 173 passed (448)\n"
        " Tests 255 passed (448)\n"
        " Tests 448 passed (448)\n"
    )
    assert _extract_test_count(vitest_output, r"Tests\s+(\d+)\s+passed") == 448


def test_contract_check_subset_does_not_trip_monotonic_ratchet(tmp_path: Path) -> None:
    repo = tmp_path / "subset_repo"
    repo.mkdir()
    verifier = DeterministicVerifier(
        VerificationConfig(
            commands=['python3 -c "print(\'454 passed\')"'],
            ratchet_test_regex=r"(\d+)\s+passed",
        )
    )
    rep = verifier.verify(
        worktree_path=repo,
        files_changed=["app.py"],
        diff_lines=10,
        baseline_test_count=454,
        contract_checks=['python3 -c "print(\'9 passed\')"'],
    )
    assert rep.passed, rep.summary
    assert rep.test_count == 454
    assert rep.ratchet_violation == ""


def test_sync_worktree_with_base_clean_and_conflict(tmp_path: Path) -> None:
    repo = tmp_path / "sync_repo"
    _init_sample_git_repo(repo)
    mgr = GitWorktreeManager(repo, base_branch="main")

    # 1. Clean non-overlapping advance on main -> integrates cleanly with zero conflicts
    wt1 = mgr.create_worktree("task-clean", 1)
    (wt1.worktree_path / "feature_a.py").write_text("x = 1\n", encoding="utf-8")
    # Advance main on an unrelated file while worker is running
    (repo / "other.py").write_text("y = 2\n", encoding="utf-8")
    subprocess.run(["git", "add", "other.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "advance main"], cwd=repo, check=True, capture_output=True)

    merged_new, conflicts, latest_sha = mgr.sync_worktree_with_base(wt1, "feat a")
    assert merged_new is True
    assert conflicts == []
    assert wt1.base_sha == latest_sha
    assert (wt1.worktree_path / "other.py").is_file()
    files_after, _, _ = mgr.stage_all_and_inspect(wt1)
    assert files_after == ["feature_a.py"]
    mgr.cleanup_worktree(wt1, delete_branch=True)

    # 2. Conflicting edit on the same file -> aborts cleanly and reports conflicting file!
    wt2 = mgr.create_worktree("task-conflict", 1)
    (wt2.worktree_path / "calc.py").write_text("def add(a, b):\n    return a + b + 100\n", encoding="utf-8")
    (repo / "calc.py").write_text("def add(a, b):\n    return a + b + 200\n", encoding="utf-8")
    subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "conflicting main edit"], cwd=repo, check=True, capture_output=True)

    merged_new2, conflicts2, _ = mgr.sync_worktree_with_base(wt2, "feat conflict")
    assert merged_new2 is False
    assert "calc.py" in conflicts2
    # Worktree must be left clean (merge aborted) so WIP save / cleanup works cleanly
    st = subprocess.run(["git", "status", "--porcelain"], cwd=wt2.worktree_path, capture_output=True, text=True, check=True)
    assert st.stdout.strip() == ""
    mgr.cleanup_worktree(wt2, delete_branch=True)


def test_sync_base_branch_fetches_and_fast_forwards_origin_main(tmp_path: Path) -> None:
    bare = tmp_path / "origin.git"
    subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)

    repo = tmp_path / "local"
    _init_sample_git_repo(repo)
    subprocess.run(["git", "remote", "add", "origin", str(bare)], cwd=repo, check=True)
    subprocess.run(["git", "push", "-u", "origin", "main"], cwd=repo, check=True, capture_output=True)

    # Simulate another PR merging directly into origin/main from a separate clone
    peer = tmp_path / "peer"
    subprocess.run(["git", "clone", str(bare), str(peer)], check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Peer"], cwd=peer, check=True)
    subprocess.run(["git", "config", "user.email", "peer@local"], cwd=peer, check=True)
    (peer / "remote_change.py").write_text("z = 99\n", encoding="utf-8")
    subprocess.run(["git", "add", "remote_change.py"], cwd=peer, check=True)
    subprocess.run(["git", "commit", "-m", "merged PR on GitHub"], cwd=peer, check=True, capture_output=True)
    subprocess.run(["git", "push", "origin", "main"], cwd=peer, check=True, capture_output=True)
    remote_sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=peer, capture_output=True, text=True, check=True).stdout.strip()

    # Local repo is now behind origin/main; create_worktree must sync and branch off remote_sha
    mgr = GitWorktreeManager(repo, base_branch="main")
    wt = mgr.create_worktree("task-remote-sync", 1)
    assert wt.base_sha == remote_sha
    assert mgr.head_sha("main") == remote_sha
    assert (wt.worktree_path / "remote_change.py").is_file()
    mgr.cleanup_worktree(wt, delete_branch=True)


def test_large_refactor_soft_limits_rename_and_lockfile_exclusion(tmp_path: Path) -> None:
    repo = tmp_path / "refactor_repo"
    _init_sample_git_repo(repo)
    (repo / "big_module.py").write_text(
        "\n".join(f"VAR_{i} = {i}" for i in range(120)) + "\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "big_module.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add big_module"], cwd=repo, check=True, capture_output=True)

    # 1. Default strict_diff_limits=False lets big refactors pass tests with size_warnings
    soft_verifier = DeterministicVerifier(
        VerificationConfig(
            commands=["pytest -q"],
            max_diff_lines=100,
            max_files_changed=3,
        )
    )
    rep_soft = soft_verifier.verify(
        worktree_path=repo,
        files_changed=["a.py", "b.py", "c.py", "d.py"],
        diff_lines=2500,
        baseline_test_count=2,
    )
    assert rep_soft.passed
    assert len(rep_soft.size_warnings) == 2
    assert "Large refactor" in rep_soft.summary

    # 2. Unlimited (0) produces zero warnings
    unlim_verifier = DeterministicVerifier(
        VerificationConfig(commands=["pytest -q"], max_diff_lines=0, max_files_changed=0)
    )
    rep_unlim = unlim_verifier.verify(
        worktree_path=repo,
        files_changed=["a.py", "b.py", "c.py", "d.py"],
        diff_lines=2500,
        baseline_test_count=2,
    )
    assert rep_unlim.passed
    assert rep_unlim.size_warnings == []

    # 3. strict_diff_limits=True still enforces hard failure when requested
    strict_verifier = DeterministicVerifier(
        VerificationConfig(
            commands=["pytest -q"],
            max_diff_lines=100,
            max_files_changed=3,
            strict_diff_limits=True,
        )
    )
    rep_strict = strict_verifier.verify(
        worktree_path=repo,
        files_changed=["a.py"],
        diff_lines=2500,
        baseline_test_count=2,
    )
    assert not rep_strict.passed

    # 4. Rename detection (-M) + lockfile exclusion keep count_prod_diff_lines accurate
    mgr = GitWorktreeManager(repo, base_branch="main")
    wt = mgr.create_worktree("task-rename-lock", 1)
    (wt.worktree_path / "big_module.py").rename(wt.worktree_path / "renamed_module.py")
    (wt.worktree_path / "pnpm-lock.yaml").write_text(
        "\n".join(f"pkg-{i}: 1.0.{i}" for i in range(300)) + "\n",
        encoding="utf-8",
    )
    mgr.stage_all_and_inspect(wt)
    assert mgr.count_prod_diff_lines(wt) == 0
    assert "renamed_module.py" in mgr.diff_stat_summary(wt)
    mgr.cleanup_worktree(wt, delete_branch=True)


def test_commit_after_sync_ignores_untracked_venv_symlinks(tmp_path: Path) -> None:
    """Regression test: untracked .venv / backend/.venv symlinks must never crash commit_and_merge."""
    repo = tmp_path / "venv_repo"
    _init_sample_git_repo(repo)
    # Create un-gitignored .venv and backend/.venv directories on the host repo
    (repo / ".venv").mkdir()
    (repo / ".venv" / "marker").write_text("venv\n", encoding="utf-8")
    (repo / "backend").mkdir()
    (repo / "backend" / "app.py").write_text("v = 1\n", encoding="utf-8")
    subprocess.run(["git", "add", "backend/app.py"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "add backend"], cwd=repo, check=True, capture_output=True)
    (repo / "backend" / ".venv").mkdir()
    (repo / "backend" / ".venv" / "marker").write_text("bvenv\n", encoding="utf-8")

    mgr = GitWorktreeManager(repo, base_branch="main")
    # 1. sync_worktree_with_base commits changes, then commit_and_merge runs with untracked .venv symlinks
    wt1 = mgr.create_worktree("task-venv-merge", 1)
    assert (wt1.worktree_path / ".venv").is_symlink()
    assert (wt1.worktree_path / "backend" / ".venv").is_symlink()
    (wt1.worktree_path / "backend" / "app.py").write_text("v = 2\n", encoding="utf-8")
    _, conflicts, _ = mgr.sync_worktree_with_base(wt1, "factory(task-venv-merge): update v")
    assert conflicts == []
    merged_sha = mgr.commit_and_merge(wt1, "factory(task-venv-merge): update v")
    assert merged_sha
    assert "v = 2" in (repo / "backend" / "app.py").read_text(encoding="utf-8")

    # 2. Same sequence for commit_for_review
    wt2 = mgr.create_worktree("task-venv-pr", 1)
    (wt2.worktree_path / "backend" / "app.py").write_text("v = 3\n", encoding="utf-8")
    _, conflicts2, _ = mgr.sync_worktree_with_base(wt2, "factory(task-venv-pr): update v3")
    assert conflicts2 == []
    sha2, ref2 = mgr.commit_for_review(wt2, "factory(task-venv-pr): update v3", open_github_pr=False)
    assert sha2 and ref2.startswith("branch:")
    mgr.cleanup_task_branches("task-venv-pr")


def test_begin_and_complete_base_merge_in_worktree_resolution_and_marker_rejection(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "in_wt_conflict"
    _init_sample_git_repo(repo)
    mgr = GitWorktreeManager(repo, base_branch="main")

    wt = mgr.create_worktree("task-inwt", 1)
    try:
        (wt.worktree_path / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n",
            encoding="utf-8",
        )
        # Conflicting advance on main touching the same area of calc.py
        (repo / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", "main adds sub"],
            cwd=repo,
            check=True,
            capture_output=True,
        )

        # 1. begin_base_merge(keep_conflicts_open=True) leaves active merge conflict open
        res = mgr.begin_base_merge(wt, "feat: add mul", keep_conflicts_open=True)
        assert res.status == "conflicted"
        assert "calc.py" in res.conflict_files
        assert "<<<<<<<" in res.conflict_diff
        merge_head = subprocess.run(
            ["git", "rev-parse", "--verify", "MERGE_HEAD"],
            cwd=wt.worktree_path,
            capture_output=True,
            text=True,
            check=False,
        )
        assert merge_head.returncode == 0

        # 2. Even if someone runs `git add` while leaving conflict markers behind,
        # complete_or_abort_base_merge MUST reject it and abort cleanly!
        (wt.worktree_path / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n"
            "<<<<<<< HEAD\n"
            "def mul(a, b):\n    return a * b\n"
            "=======\n"
            "def sub(a, b):\n    return a - b\n"
            ">>>>>>> main\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=wt.worktree_path, check=True)
        ok_bad, remaining_bad = mgr.complete_or_abort_base_merge(
            wt, res.latest_base_sha, "feat: add mul"
        )
        assert ok_bad is False
        assert "calc.py" in remaining_bad
        # MERGE_HEAD must be aborted and working tree restored cleanly
        assert (
            subprocess.run(
                ["git", "rev-parse", "--verify", "MERGE_HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                check=False,
            ).returncode
            != 0
        )
        st = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=wt.worktree_path,
            capture_output=True,
            text=True,
            check=True,
        )
        assert st.stdout.strip() == ""

        # 3. Clean resolution (keeping both edits, zero markers) commits merge cleanly
        res2 = mgr.begin_base_merge(wt, "feat: add mul", keep_conflicts_open=True)
        assert res2.status == "conflicted"
        (wt.worktree_path / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n\n"
            "def sub(a, b):\n    return a - b\n\n"
            "def mul(a, b):\n    return a * b\n",
            encoding="utf-8",
        )
        ok_good, remaining_good = mgr.complete_or_abort_base_merge(
            wt, res2.latest_base_sha, "feat: add mul"
        )
        assert ok_good is True
        assert remaining_good == []
        assert wt.base_sha == res2.latest_base_sha
        assert (
            subprocess.run(
                ["git", "rev-parse", "--verify", "MERGE_HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                check=False,
            ).returncode
            != 0
        )
        assert (
            subprocess.run(
                ["git", "merge-base", "--is-ancestor", res2.latest_base_sha, "HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                check=False,
            ).returncode
            == 0
        )
        resolved_src = (wt.worktree_path / "calc.py").read_text(encoding="utf-8")
        assert "def sub" in resolved_src and "def mul" in resolved_src
        assert "<<<<<<<" not in resolved_src

        # 4. Subsequent sync is up_to_date
        res3 = mgr.begin_base_merge(wt, "feat: add mul", keep_conflicts_open=True)
        assert res3.status == "up_to_date"
        assert res3.conflict_files == []
    finally:
        mgr.cleanup_worktree(wt, delete_branch=True)


def test_abort_base_merge_clears_merge_head_after_staged_plus_unstaged_edits_and_rejects_resolver_committed_markers(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "hardened_abort_repo"
    _init_sample_git_repo(repo)
    mgr = GitWorktreeManager(repo, base_branch="main")

    wt = mgr.create_worktree("task-hard-abort", 1)
    try:
        (wt.worktree_path / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n",
            encoding="utf-8",
        )
        (repo / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=repo, check=True)
        subprocess.run(
            ["git", "commit", "-m", "main adds sub"],
            cwd=repo,
            check=True,
            capture_output=True,
        )

        # 1. Stage a conflicted file, then modify it again (working != index != HEAD) so
        # `git merge --abort` / `git reset --merge` fail; abort_base_merge must still clear MERGE_HEAD!
        res1 = mgr.begin_base_merge(wt, "feat: add mul", keep_conflicts_open=True)
        assert res1.status == "conflicted" and res1.pre_merge_sha
        subprocess.run(["git", "add", "calc.py"], cwd=wt.worktree_path, check=True)
        (wt.worktree_path / "calc.py").write_text(
            "<<<<<<< HEAD\nbroken edit after git add\n=======\nstill broken\n>>>>>>> main\n",
            encoding="utf-8",
        )
        mgr.abort_base_merge(wt, reset_to_sha=res1.pre_merge_sha)
        assert (
            subprocess.run(
                ["git", "rev-parse", "--verify", "MERGE_HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                check=False,
            ).returncode
            != 0
        )
        assert (
            subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            == res1.pre_merge_sha
        )
        assert (
            subprocess.run(
                ["git", "status", "--porcelain"],
                cwd=wt.worktree_path,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            == ""
        )

        # 2. If a rogue resolver ignores instructions and runs `git add` + `git commit` while
        # leaving conflict markers in the file, complete_or_abort_base_merge MUST catch it and reset HEAD!
        res2 = mgr.begin_base_merge(wt, "feat: add mul", keep_conflicts_open=True)
        assert res2.status == "conflicted"
        (wt.worktree_path / "calc.py").write_text(
            "def add(a, b):\n    return a + b\n"
            "<<<<<<< HEAD\n"
            "def mul(a, b):\n    return a * b\n"
            "=======\n"
            "def sub(a, b):\n    return a - b\n"
            ">>>>>>> main\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "calc.py"], cwd=wt.worktree_path, check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Rogue",
                "-c",
                "user.email=rogue@local",
                "commit",
                "--no-edit",
            ],
            cwd=wt.worktree_path,
            check=True,
            capture_output=True,
        )
        ok_rogue, remaining_rogue = mgr.complete_or_abort_base_merge(
            wt,
            res2.latest_base_sha,
            "feat: add mul",
            pre_merge_sha=res2.pre_merge_sha,
            conflict_files=res2.conflict_files,
        )
        assert ok_rogue is False
        assert "calc.py" in remaining_rogue
        assert (
            subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=wt.worktree_path,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            == res2.pre_merge_sha
        )
    finally:
        mgr.cleanup_worktree(wt, delete_branch=True)
