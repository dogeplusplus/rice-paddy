---
name: project-goals
description: How success is measured for the overall project and its subsystems.
roles: [supervisor, scout, judge]
load: always
---
# Project Goals & Success Criteria

Evaluate every proposed task, prioritization decision, and code review against concrete outcomes—not vanity metrics (lines of code, file count, or raw test count):

1. **Tie work to user or system outcomes:** Every task should clearly advance a feature in `SPEC.md`/milestones, fix a real defect, or measurably improve reliability, latency, or UX clarity.
2. **Subsystem health:** Check whether the target subsystem has measurable gaps (unwired flows, edge-case bugs, broken states, slow hot paths) rather than inventing cosmetic polish.
3. **Know when to stop:** If open milestones and real user goals are satisfied with no verified defects, return `caught_up` / `needs_human_direction` instead of generating busywork.
4. **Verify end-state behavior:** A task is only done when its acceptance criteria are proven by deterministic checks or real observed behavior.
