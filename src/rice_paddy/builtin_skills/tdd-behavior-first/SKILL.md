---
name: tdd-behavior-first
description: Write focused behavior-first tests against real code paths without mocking away the system under test.
roles: [implementer]
load: always
---
# Behavior-First Testing Discipline

1. **Test observable behavior, not implementation details:** Assert on real outputs, state transitions, HTTP/CLI contracts, and edge cases rather than internal helper call counts.
2. **Never mock away what you are testing:** Use real in-memory/temp-dir fixtures whenever feasible; only mock external network/third-party boundaries.
3. **Cover the failure & edge path:** Include at least one meaningful edge or error case alongside the happy path.
4. **Never weaken or delete existing assertions:** Keep test files modular (< 500 lines) and fast.
