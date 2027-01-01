---
name: security-hygiene
description: Input validation, safe queries, auth checks, and secret hygiene when touching sensitive backend paths.
roles: [implementer]
load: auto
paths: ["*auth*", "*security*", "*api*", "*server*", "*route*", "*db*", "*.sql", "*middleware*"]
keywords: [auth, token, password, secret, sql, upload, webhook, cors, session, permission, security]
---
# Security Hygiene

When touching auth, API routes, persistence, or external inputs:

1. **Validate & sanitize at boundaries:** Enforce explicit schemas/types and reject malformed or oversized inputs with clear 4xx responses.
2. **Zero injection vectors:** Always use parameterized SQL queries, avoid `shell=True` with untrusted strings, and sanitize/escape rendered HTML.
3. **Fail closed on auth & permissions:** Explicitly verify authorization before mutating state or reading private data.
4. **Never hardcode or log secrets:** Keep tokens, API keys, and credentials out of source files, error messages, and client bundles.
