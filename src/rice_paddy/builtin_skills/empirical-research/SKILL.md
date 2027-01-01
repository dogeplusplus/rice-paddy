---
name: empirical-research
description: Stress-test new ideas, refactors, and dependencies against principles, goals, and real repo evidence before queuing work.
roles: [scout, supervisor]
load: auto
keywords: [refactor, architecture, performance, latency, memory, cache, migrate, dependency, library, rewrite, scale, benchmark]
---
# Empirical Research Gate

Before proposing or approving any architectural change, performance optimization, or new dependency:

1. **Ground in real evidence:** Cite exact files, line counts, symbol names, or measured bottlenecks observed in the repository map/code—never speculate about problems you haven't verified.
2. **Check against goals & principles:** Confirm the change actually moves a measurable project goal and does not violate `design-principles` (especially *delete before abstracting*).
3. **Prefer falsifiable hypotheses:** Include a concrete `contract_checks` command or measurable acceptance criterion that proves the improvement worked.
4. **Reject premature optimization:** Do not propose complex caching, new dependencies, or rewrites unless the current implementation is demonstrably failing or hitting a real limit.
