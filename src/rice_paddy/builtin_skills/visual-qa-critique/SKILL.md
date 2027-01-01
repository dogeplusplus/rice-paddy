---
name: visual-qa-critique
description: Structured visual and UX rubric when live browser screenshots are attached to a review.
roles: [judge]
load: auto
keywords: [screenshot, visual, layout, ui, frontend]
---
# Visual QA Critique

When evaluating live browser screenshots alongside a diff:

1. **Inspect actual pixels:** Open the attached desktop/mobile screenshot files directly before approving.
2. **Check layout integrity:** Return `REVISE` on clipped text, overlapping controls, broken alignment, horizontal overflow, or unreadable contrast.
3. **Check functional clarity:** Ensure primary actions, labels, and empty/error states are legible and free of raw debug artifacts or console/5xx errors.
