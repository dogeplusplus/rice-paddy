---
name: root-cause-discipline
description: Fix the first place the system went wrong and test shared premises directly before retrying a failed fix.
roles: [implementer, judge]
load: always
---
# Root-Cause Discipline

1. **Trace to the origin:** Reproduce the failure and follow it to the first wrong decision in code instead of patching the symptom site.
2. **No bug-hiding guards:** A null check, fallback, retry, or swallowed error is only valid when the state it handles is legitimate. If the state should never exist, fix what produced it.
3. **Fix the pattern, not one instance:** Check sibling code paths for the same fault and fix them together.
4. **Attack the premise after two failures:** If two attempts sharing one assumption fail the same gate, stop coding. Write down that assumption and run a direct observation that can falsify it before trying again.
