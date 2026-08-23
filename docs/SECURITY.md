# Security Model

## Core rules

- Customer-owned resources are organization-scoped in application queries and critical database relationships.
- Dashboard users authenticate with Secure/HttpOnly session cookies; browser JavaScript never stores private API keys.
- Public/server API callers authenticate with scoped, hashed API keys.
- Secrets are encrypted at rest and are never returned by ordinary read APIs.
- Secret plaintext must not enter snapshots, logs, audit events, outbox events or webhooks.
- Unsafe dashboard mutations enforce a same-origin/CSRF boundary.
- Outbound Tool/credential URLs must pass shared SSRF policy.
- Retryable external effects use idempotency and durable attempts.
- Rate limiting fails closed when the shared limiter store is unavailable.

## Repository hygiene

Runtime `.env*` files are not checkpoint artifacts. Only `.env.example` files belong in source archives. Generated build output and local AI-agent/template scaffolding are excluded.

Run:

```bash
bash scripts/verify-repository.sh
```

before packaging a checkpoint.

## Vulnerability handling

Do not put credentials, exploit payloads containing secrets, private customer data or production database copies into issues or logs. Security defects should be reproduced with synthetic data and minimized test cases.
