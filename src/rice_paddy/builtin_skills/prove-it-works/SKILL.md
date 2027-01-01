---
name: prove-it-works
description: Verify every claim against real command output, exit codes, and observed diffs rather than proxies or assumptions.
roles: [implementer, judge]
load: always
---
# Prove It Works

1. **Verify the real artifact:** Run the actual test, CLI, or code path and read the full exit code and output. Never treat "it compiles", mocks, cached logs, or self-reports as proof.
2. **Inspect the exact disagreement:** When a check fails, read the concrete assertion diff or traceback before editing code. A failing test only proves the check when it fails for the expected reason.
3. **Check the real diff and state:** Inspect `git diff` and final file/DB state before declaring done. Confirm every claimed behavior exists in the actual patch.
4. **Prefer deterministic checks:** Run a repeatable command or test that exercises the new behavior directly and fails loudly if broken.
