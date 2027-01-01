---
name: design-principles
description: Durable architectural and product principles used to make engineering tradeoffs.
roles: [supervisor, scout, implementer, judge]
load: always
---
# Design Principles

Use these durable principles whenever choosing between implementations or reviewing diffs:

1. **Experience & correctness first:** Prioritize clear user outcomes and data integrity over implementation convenience. Never silently swallow errors, drop data, or fall back to fake/mocked behavior without explicit indication.
2. **Delete before abstracting:** Prefer the simplest direct solution. Do not introduce generic frameworks, factories, or indirection layers until at least 3 concrete call sites justify them.
3. **Make invalid states unrepresentable:** Enforce invariants at module boundaries (types, schemas, assertions) instead of scattering defensive checks everywhere.
4. **Cohesive vertical slices:** Wire features end-to-end (data, logic, UI/CLI, tests) rather than landing orphaned helpers or half-connected abstractions.
5. **Respect existing repo conventions:** Match the codebase's idioms, file layout, and naming unless a task explicitly asks for a refactor.
