---
name: encode-lessons-structurally
description: Prevent recurring failure classes via architecture, types, lints, or regression tests instead of adding more prose rules.
roles: [scout, implementer, supervisor]
load: auto
keywords: [recurring, repeat, again, flake, regression, prevent, harden, guardrail, lint, check]
---
# Encode Lessons Structurally

When fixing a bug or failure mode that has happened before, climb the prevention ladder in order:

1. **Architecture first:** Give each state one owner, remove duplicate lists, and delete unsafe paths so the mistake cannot be written.
2. **Types and deterministic checks next:** Enforce invariants with strict types, schema validation, or a fast lint/check whose error names the right API.
3. **Regression test proving failure:** Add a behavior test that would fail on the old bug and passes on the fix.
4. **Prose last:** Add documentation or prompt instructions only for judgment calls that cannot be checked mechanically.
