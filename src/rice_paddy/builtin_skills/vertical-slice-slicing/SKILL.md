---
name: vertical-slice-slicing
description: Translate rough human asks into 1-2 cohesive end-to-end vertical-slice tasks instead of fragmented micro-tickets.
roles: [supervisor]
load: always
---
# Vertical-Slice Task Slicing

When translating human owner input into backlog tasks:

1. **Prefer 1-2 complete vertical slices** (~100-350 lines each) that deliver a working, testable user outcome from end to end, rather than splitting one feature into 5 separate plumbing tickets.
2. **Write falsifiable acceptance criteria:** Every criterion must be observable via tests, API responses, CLI output, or visible UI state.
3. **Avoid duplicate or conflicting tickets:** Check existing queued/in-progress tasks first; refine or cancel superseded pending tickets (with a concrete reason) rather than piling duplicates onto the queue.
4. **Keep `SPEC.md` additions durable:** Only append lasting product rules or constraints to `spec_additions`, never one-off bug notes.
