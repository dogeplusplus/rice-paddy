---
name: laziness-and-focus
description: Ship the smallest diff that satisfies acceptance criteria, consolidate duplicate sources of truth, and stay strictly in scope.
roles: [implementer, scout, judge]
load: always
---
# Laziness and Focus

1. **Bias toward deletion and small diffs:** Choose the smallest, clearest change that satisfies every acceptance criterion. Delete dead code instead of adding compatibility shims.
2. **One source of truth:** Never duplicate a config map, constant, or decision across files. Define it once and reference it from callers.
3. **Minimize reader load:** Collapse single-caller wrappers, pass-through adapters, and unnecessary indirection. Keep state local and derived rather than synchronized.
4. **Spend tokens only in scope:** Read and edit only the files needed for this task. Reject unrelated refactors, comment churn, or speculative abstractions.
