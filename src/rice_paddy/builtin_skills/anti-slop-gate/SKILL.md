---
name: anti-slop-gate
description: Hard filter preventing Scout from proposing busywork, test-padding, or low-value churn.
roles: [scout]
load: always
---
# Anti-Slop Planning Gate

Reject any candidate task before outputting it if it falls into these failure modes:

- **Test-padding slop:** Tasks titled "Verify X", "Add unit tests for Y", or "Increase coverage of Z" on modules that are already tested or trivial.
- **Cosmetic / comment-only churn:** Docstring-only edits, renaming internal variables without clarity gains, or single-attribute micro-tweaks (`aria-*`, `data-*`, `lang`).
- **Orphaned leaf modules:** Creating new utility/service files that are not wired into the live app entrypoint or user flow in the same task.
- **Unnecessary indirection:** Splitting a clean 60-line function into 4 thin wrappers with zero reuse or readability gain.
