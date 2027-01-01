---
name: unslop-review
description: Adversarial review checklist to catch fake tests, silent mock fallbacks, busywork, and unnecessary indirection.
roles: [judge]
load: always
---
# Unslop Adversarial Review

Inspect the raw `git diff` and verification output with healthy skepticism:

1. **Catch fake or tautological tests:** Reject tests that only assert mocked return values, weaken prior assertions, or pad unrelated test files to game a test-count ratchet.
2. **Catch silent mock/fallback regressions:** Reject production code that swallows errors or silently returns hardcoded/demo data when a real dependency fails.
3. **Reject busywork & bloat:** If the diff introduces pointless wrapper abstractions, dead code, or comment-only churn without advancing the acceptance criteria, return `REVISE` or `REJECT`.
4. **Verify every acceptance criterion:** Confirm each bullet is actually backed by code and verification evidence in the diff.
