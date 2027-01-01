---
name: security-audit
description: Targeted security audit rubric for Blind Judge when sensitive backend/auth/API paths change.
roles: [judge]
load: auto
paths: ["*auth*", "*security*", "*api*", "*server*", "*route*", "*db*", "*.sql", "*middleware*"]
keywords: [auth, token, password, secret, sql, upload, webhook, cors, session, permission, security]
---
# Security Audit Rubric

When reviewing diffs touching auth, API, database, or external-input paths, return `REVISE` if you spot:

- Unparameterized SQL or command execution with interpolated user input.
- Missing auth/ownership checks on state-mutating or private read endpoints.
- XSS / unsanitized HTML injection (`innerHTML` / `dangerouslySetInnerHTML`) with untrusted strings.
- Hardcoded secrets, tokens logged to stdout/errors, or overly permissive CORS/path traversal.
