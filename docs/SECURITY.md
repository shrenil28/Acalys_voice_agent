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

## Browser storage

**No secret-bearing production configuration may use browser storage as authoritative or
persistent state.**

There is exactly ONE sanitization boundary. It is a synchronous policy applied inside the
settings storage read path and invoked again at module scope in the provider every page
mounts, so it runs before React renders and before any store hydrates, on every load
regardless of route. Feature hooks must never perform credential-storage cleanup of their own:
a superseded helper once survived beside the current one and read "preferences, no
credentials" as "nothing to strip, delete it", destroying preferences the sanitizer had just
preserved. A structure test pins that only one boundary exists.

The policy matches by normalised property name at any depth, and separately by HEADER NAME,
because a record shaped `{ key: "Authorization", value: "Bearer ..." }` carries its
sensitivity in a value rather than in a property name and defeats name-only inspection.

Residue found in a browser is destroyed, never migrated. Uploading it would turn an insecure
cache into authoritative server state without the user asking, treating values of unknown
provenance as trustworthy.

### Global audit of browser storage, 26 August 2026

Eighteen call sites write to `localStorage`. Two are display preferences (sidebar collapse)
and carry nothing. The remainder persist domain state. Answering the narrow question -- does
any surface persist credentials, tokens, secrets, or authoritative server state? -- gives two
classes of finding.

**Secret material (release blockers):**

| Surface | Finding | State |
|---|---|---|
| `features/settings/use-settings.ts` | `org.headers` accepts arbitrary names, so `Authorization: Bearer ...` reached storage in plaintext | CLOSED -- sensitive header values are blanked at the boundary |
| `features/monitoring/use-notifiers.ts` | `NotifierHeader { id, key, value }` was persisted with no sanitization; a notifier carrying an `Authorization` header stored a token in plaintext | CLOSED -- the module reads through `sanitizeStoredEntry` and writes through `sanitizeForStorage`, which keeps only the fields declared in `PERSISTABLE_NOTIFIERS` and then strips secret-bearing values from what is left, so an undeclared or secret-bearing value never reaches storage and an already-stored one is stripped on read. The in-memory list keeps what the user typed for the session; only storage is stripped |
| `features/assistants/use-assistants.ts` | `advanced.serverUrlSecret` is persisted with the Assistant. Latent rather than live: nothing populates it today, because the editor sends secrets through a write-only endpoint. The field is stored, so the surface was one UI wiring away from leaking it | CLOSED -- routed through the same boundary |

The Assistant case is worth recording as a method failure, not just a finding. The first audit
grepped for a fixed list of field names and `serverUrlSecret` was not on it, so a store that
persists credential material was reported clean. The structure suite now applies the POLICY --
any storage-writing module naming a field the sanitizer would strip must route through the
sanitizer -- so the audit cannot miss a name again.

The "exactly one boundary" rule is likewise stated as a rule rather than a list of permitted
filenames: removing a storage entry is legitimate only when the file also uses the shared
sanitizer. An allowlist would need editing whenever a store is onboarded, and editing it to
make a failure disappear is how such a rule quietly stops meaning anything.

No other storage-writing module names credential fields; the only matches elsewhere are
comments recording this history.

**Authoritative state in the browser (not secret, but not durable truth):**

`use-squads`, `use-tools`, `use-campaigns`, `use-monitors`, `use-notifiers`,
`use-issue-status`, `use-structured-outputs`, `use-files`, `use-boards`, `use-phone-numbers`,
`use-evals`, `use-simulation-suites`, and the Assistant folder list persist domain resources
to `localStorage`. That is browser storage acting as the system of record for control-plane
data, which PostgreSQL is supposed to own. These are product-completeness gaps rather than
secret leaks, and each needs its own slice; they are recorded here so the scale is visible
rather than discovered one page at a time.

## Repository hygiene

Runtime `.env*` files are not checkpoint artifacts. Only `.env.example` files belong in source archives. Generated build output and local AI-agent/template scaffolding are excluded.

Run:

```bash
bash scripts/verify-repository.sh
```

before packaging a checkpoint.

## Vulnerability handling

Do not put credentials, exploit payloads containing secrets, private customer data or production database copies into issues or logs. Security defects should be reproduced with synthetic data and minimized test cases.
