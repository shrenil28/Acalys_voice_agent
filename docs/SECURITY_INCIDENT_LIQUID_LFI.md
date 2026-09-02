# Security incident — Liquid template local file read

Opened 2026-08-30. Vulnerability fixed in `a220145`. **Environment assessed 2026-09-02: this
platform is pre-deployment.** The rotation actions below are re-scoped accordingly and become a
pre-production gate rather than outstanding production risk — see *Assessed blast radius*.

---

## What the defect was

`RuntimeTemplate`'s Liquid engine was configured with `dynamicPartials: false`, which stops a
partial whose filename comes from a **variable**. It does not stop a **literal** one. With no
`root` and no `fs` adapter configured, liquidjs resolves literal partials against the process
working directory — `backend/` — and `.env` lives there.

```
{% include .env %}          -> file contents rendered
{% include package.json %}  -> file contents rendered
```

Confirmed by execution against the real module before the fix, not by inspection.

**Why the blast radius is not just "a file read":** rendered template output reaches a caller's
ear (spoken), the model provider, outbound tool request bodies, and the durable Call artifact.
Four separate exfiltration routes, all reachable by a tenant who can author an Assistant prompt,
a handoff message, or a tool parameter template.

**Fix.** The engine is denied a filesystem outright — a non-existent `root` plus an `fs` adapter
that refuses every operation. Chosen over pattern-matching tag spellings because a denylist must
anticipate `include`, `render`, `layout`, whitespace-control forms, quoting variants and any
future tag; an engine that cannot open a file has nothing to spell. Regression matrix in
`tests/unit/runtime-template.spec.ts` covers literals, relative/absolute traversal, single and
double URL-encoding, backslashes, null-byte and extension confusion, nesting, loops, symlink
targets, and asserts the module exposes no file-path API. Mutation-pinned: restoring the
filesystem fails the matrix.

---

## Exposure assumption

The fix cannot retroactively prove non-exploitation. **Treat every secret readable from
`backend/` as potentially disclosed** for any deployment where this build was reachable by
anyone beyond a trusted local developer.

If this instance was only ever localhost single-developer, impact is negligible — but the
assumption should be recorded explicitly either way, not left implicit.

---

## Secret inventory and rotation classification

`backend/.env` holds 22 keys. Values are never recorded here or anywhere in the repository.

### Rotate — safe, no migration needed

| Key | Why | Note |
|---|---|---|
| `DASHBOARD_GATEWAY_SHARED_SECRET` | Gateway↔backend authentication | Must change in the gateway and backend **together**; a mismatch fails closed (requests rejected), so a brief coordinated cutover is safer than a rolling one |
| `AUTH_LOGIN_THROTTLE_KEY_SECRET` | HMAC key deriving login-throttle bucket identity | Rotation resets throttle buckets — existing counters are abandoned, briefly relaxing lockout for in-flight attackers. Rotate at a quiet moment |

### Rotate — requires a coordinated infrastructure change

| Key | Why | Note |
|---|---|---|
| `DATABASE_URL` (password component) | Postgres credentials | Requires `ALTER ROLE` in Postgres **and** the env change together. **Cannot be done in the current session — Docker is not running.** |
| `REDIS_URL` | Redis connection | Verify whether it carries credentials in the target deployment; the local value does not |

### DO NOT rotate yet — blocked on a code change

| Key | Why | Status |
|---|---|---|
| `CREDENTIAL_MASTER_KEY_BASE64` | AES-256-GCM master key for encryption at rest | **BLOCKED** |

**This is the finding that matters most, and it is worse than "needs a migration".**

`EncryptionService` writes `keyVersion: 1` as a **hardcoded literal** and `decrypt()` never reads
the field. There is exactly one key and no mechanism to hold two. Replacing the value today makes
**every stored ciphertext permanently undecryptable**.

What that key protects, via `EncryptionService` and an HKDF-derived subkey:

- `CredentialService` — tenant provider credentials (model, transcriber, voice, telephony)
- `tool-version.service` — tool secrets, including server URL secrets
- `assistant-version.service` — assistant-held secrets
- `hashIp()` — the session IP fingerprint HMAC (separate HKDF context, so not key-reuse)

So the exposure question is sharper than the rotation question: if this key leaked **and** an
attacker also holds a database dump, every tenant's stored provider credentials are decryptable.
Those third-party credentials should be rotated **at their respective providers**, which does not
depend on Acalys' own key rotation and can start immediately.

**Prerequisite work before the master key can be rotated at all:**

1. Make `keyVersion` real — accept a set of keys, encrypt under the current one, decrypt by the
   version recorded on the row.
2. Add the new key alongside the old.
3. Re-encrypt every stored ciphertext, forward-only and resumable.
4. Verify no row remains at the old version.
5. Only then retire the old key.

### Not secrets — no action

`AUTH_LOGIN_FAILURE_LIMIT`, `AUTH_LOGIN_FAILURE_WINDOW_SECONDS`, `AUTH_SIGNUP_RATE_LIMIT_MAX`,
`DASHBOARD_ORIGIN`, `EDGE_RATE_LIMIT_MAX`, `HOST`, `LOG_LEVEL`, `NODE_ENV`, `PORT`,
`SESSION_COOKIE_NAME`, `SESSION_IDLE_TTL_SECONDS`, `SESSION_MAX_ACTIVE_PER_USER`,
`SESSION_REAPER_INTERVAL_SECONDS`, `SESSION_REVOKED_RETENTION_DAYS`,
`SESSION_TOUCH_INTERVAL_SECONDS`, `SESSION_TTL_SECONDS`, `TRUST_PROXY_HOPS`.

### Session invalidation

There is **no session-signing secret** to rotate — sessions are database-backed (hence the
reaper, the revoked-retention window, and the per-user active cap). Invalidating sessions is
therefore a database operation, not a key change, and it is independent of everything above.
Decide it separately on whether session tokens themselves are considered exposed.

---

## Status

```
Liquid filesystem isolation        IMPLEMENTED / VERIFIED   a220145
LFI regression matrix              IMPLEMENTED / VERIFIED   mutation-pinned
Exposure assumption recorded       DONE

DASHBOARD_GATEWAY_SHARED_SECRET    ROTATION REQUIRED        not executed
AUTH_LOGIN_THROTTLE_KEY_SECRET     ROTATION REQUIRED        not executed
DATABASE_URL password              ROTATION REQUIRED        blocked: Docker down
Third-party provider credentials   ROTATION REQUIRED        rotate at the provider
CREDENTIAL_MASTER_KEY_BASE64       ROTATION BLOCKED         keyVersion is decorative
Session invalidation               DECISION OPEN            DB-backed, not a key rotation
```

**The incident stays open until the rotations above are executed.** None of them were performed
by the change that fixed the vulnerability, and no rotation is claimed here that did not happen.


---

## Assessed blast radius (2026-09-02)

The rotation list was written for a deployed platform. This one is not deployed, so the actions
were re-scoped against what is actually exposed rather than what a production incident would
require.

Verified, not assumed:

| Check | Result |
|---|---|
| `backend/.env` tracked by git | **No** — matched by `backend/.gitignore:4` |
| Any `.env` added in any commit, any branch | **None** (`git log --all --diff-filter=A -- '*.env'`) |
| Third-party provider credentials in `.env` | **None** — no model, transcription, telephony or media-server keys |
| Tenant data at risk | **None** — local development database |

`.env` holds three locally generated secrets (`CREDENTIAL_MASTER_KEY_BASE64`,
`DASHBOARD_GATEWAY_SHARED_SECRET`, `AUTH_LOGIN_THROTTLE_KEY_SECRET`) and a local `DATABASE_URL`.

**The highest-value action in the original list — rotating tenant provider credentials at their
providers — has nothing to act on**, because no such credentials exist in this environment. That
was the item that did not depend on the key rotation, and it is empty here.

### Re-scoped actions

| Action | Status |
|---|---|
| Rotate tenant provider credentials at providers | **N/A** — none exist in this environment |
| Regenerate the three local dev secrets | **OPTIONAL** — cheap, no data depends on them being stable |
| Staged master-key rotation, Phases B→E | **NOT REQUIRED NOW** — no production ciphertext to preserve. A dev database can simply be recreated |
| Revoke active dashboard sessions | **N/A** — development sessions only |

> Regenerating `CREDENTIAL_MASTER_KEY_BASE64` without the Phase C backfill makes every existing
> encrypted row in that database unreadable. In development that is usually acceptable because the
> database can be recreated — but it is a deliberate choice, not a no-op, and the runbook exists
> precisely so that this stops being acceptable the moment real data appears.

### Pre-production gate

Before this platform first handles real tenant data, all of the following must be true:

- [ ] `CREDENTIAL_MASTER_KEY_BASE64` is generated by the approved secret-management process, not a
      development value that has ever existed on a laptop
- [ ] `DASHBOARD_GATEWAY_SHARED_SECRET` and `AUTH_LOGIN_THROTTLE_KEY_SECRET` likewise
- [ ] The production database password has never been a development value
- [ ] `docs/RUNBOOK_ENCRYPTION_KEY_ROTATION.md` has been executed at least once against a staging
      environment, so the procedure is known to work before it is needed under pressure

Every development secret that has ever existed on a developer machine is to be treated as
already disclosed, whether or not the LFI was ever exercised against it. That is the assumption
this gate encodes, and it is why the list above is about never promoting dev values rather than
about rotating them now.
