---
name: model-the-domain
description: Encode stateful logic in explicit typed states or registries and isolate concurrent writers before adding locks.
roles: [implementer, scout]
load: auto
keywords: [state, machine, workflow, retry, queue, sync, status, phase, lifecycle, conflict, orchestrator, parser]
---
# Model the Domain

1. **Use explicit types over scattered flags:** Replace parallel booleans, stringly-typed phases, and growing if/else chains with explicit enums, dataclasses, state transitions, or dispatch registries.
2. **Make illegal states unrepresentable:** Validate external inputs once at the boundary so internal workflow logic trusts typed domain structures.
3. **Separate before serializing shared state:** When concurrent workers or phases touch state, give each actor its own isolated file, key, or branch and merge at read time.
4. **Serialize structurally only when required:** Reach for locks, compare-and-swap, or a single writer only when one shared write target is a real invariant. Never rely on prompt instructions for concurrency control.
