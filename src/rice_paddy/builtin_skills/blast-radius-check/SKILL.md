---
name: blast-radius-check
description: Audit all callers and downstream consumers before changing shared signatures, schemas, configs, or contracts.
roles: [implementer, judge]
load: auto
keywords: [refactor, migrate, rename, schema, api, contract, shared, lock, merge, config, auth, database, state]
---
# Blast-Radius Check

1. **Audit every consumer first:** Before changing a shared function signature, schema, config key, route, or data contract, search the whole repository for all callers and references.
2. **Check beyond symbol grep:** Inspect wire formats, JSON/TOML serialization, SQL columns, CLI flags, tests, and config defaults that depend on the old shape.
3. **Migrate in one wave:** Update all affected consumers in the same change and delete legacy aliases or dead paths once migrated unless backwards compatibility is explicitly required.
4. **Prove the safety invariant:** Run real tests or commands exercising the changed boundary across consumers rather than relying on static inspection alone.
