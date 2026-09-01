# Runbook — rotating the encryption master key

Operator procedure for replacing `CREDENTIAL_MASTER_KEY_BASE64`. Phases B through E; Phase A
(multi-key support) shipped in `15d4e39`, and the preflight and backfill in `dd29cc9`.

**Read the abort gates before starting.** The last step of this procedure is irreversible, and
the whole point of the staging is that everything before it is not.

---

## What this key protects

One AES-256-GCM key encrypts every secret this platform stores, across nine domains:

| Domain | Holds |
|---|---|
| `organization_webhook_signing_secret` | Outbound webhook signing secret |
| `organization_credentials` | Tenant provider credentials |
| `tool_http_headers` / `tool_draft_http_headers` / `tool_version_http_headers` | Tool request header values |
| `assistant_secrets` / `assistant_draft_secrets` | Assistant server-URL secrets |
| `assistant_runtime_server_headers` / `assistant_draft_runtime_server_headers` | Runtime server header values |

An HKDF-derived subkey also produces the session IP fingerprint HMAC. That derivation is
independent of ciphertext and needs no migration, but rotating the master key changes those
fingerprints, so historical session-IP correlation will not match across the rotation. That is
expected and is not data loss.

---

## Commands

```bash
npm run rotate:key -- preflight              # counts by key version, per domain. Read-only.
npm run rotate:key -- backfill <from> [size] # re-encrypt rows from <from> to the active version
npm run rotate:key -- verify <version>       # assert a version holds nothing and is not active
```

The command cannot add a key, cut the active write version, or remove a key. Those are
configuration changes, deliberately kept in deployment so that retiring a key and destroying the
data it protected cannot happen in one action.

Output is counts, domain names and version numbers only — safe to paste into a ticket.

---

## Phase B — introduce v2 and cut writes

1. Generate a new 32-byte key through the approved secret-management process. It must be
   base64 and decode to exactly 32 bytes; anything else is refused at boot.
2. Deploy configuration holding **both** keys, with v1 still the active write version:
   ```
   CREDENTIAL_MASTER_KEY_BASE64=<v1>      # version 1, unchanged
   CREDENTIAL_KEYRING=2:<v2>              # version 2, readable
   CREDENTIAL_ACTIVE_KEY_VERSION=1
   ```
3. Restart and confirm a clean boot. A keyring missing its active key, holding a duplicate
   version, or carrying unusable material fails at startup rather than later on one row.
4. Confirm existing rows still decrypt — open one credential and one tool in the dashboard.
5. Cut writes to v2 by setting `CREDENTIAL_ACTIVE_KEY_VERSION=2`. Restart.
6. Confirm a clean boot again.
7. **Verify new writes land on v2.** Create or edit one secret in each domain you can reach
   through the product, then run `preflight` and confirm a v2 count appeared. Do not infer this
   from configuration; confirm it from the counts.
8. Run `preflight`.

**ABORT if** the preflight reports unknown versions or rows missing a key version. Both mean the
inventory cannot account for every row. Investigate before going further — a later retirement
decision would rest on an incomplete count.

**Rollback at this point is trivial:** set the active version back to 1 and restart. Rows already
written under v2 stay readable because v2 remains in the keyring.

---

## Phase C — re-encrypt existing rows

1. Record the preflight counts. They are the baseline for "done".
2. Run the backfill:
   ```bash
   npm run rotate:key -- backfill 1 100
   ```
3. Re-run it until it reports nothing re-encrypted. The job is bounded and resumable — it holds
   no cursor, so a crashed run simply resumes, and a finished run reports zero.
4. Watch three numbers per domain: `reencrypted`, `skippedConcurrent`, `scanned`.

`skippedConcurrent` is **not** a failure. It means a tenant changed that secret between the
backfill reading it and writing it, and the compare-and-set correctly refused to overwrite the
newer value. Re-run until the count settles.

**A high or non-decreasing skip rate is safe but worth investigating** — it means heavy
concurrent editing, or a process still writing under the old version.

**ABORT a domain if** a decrypt fails. The ciphertext is preserved and nothing is rewritten.
Stop that domain and investigate provenance before continuing; do not retry blindly.

### Rolling deployments

While both old and new nodes are running, **old nodes still write v1**. New v1 rows appearing
after the cutover is the expected symptom, not a fault.

**Phase D cannot be declared complete until every old node is gone and a subsequent preflight
still reports zero v1.** If a fresh v1 row appears after that point, a misconfigured process
still exists — find it before proceeding.

---

## Phase D — prove retirement is safe

"The backfill said it finished" is not evidence. Every item below must hold:

- [ ] Registry completeness test passes (`encryption-rotation.e2e.spec.ts`) — proves the count
      covers every encrypted column the schema actually has, not just the ones someone remembered
- [ ] All nine domains report **v1 = 0**
- [ ] Rows missing a key version = **0**
- [ ] Unknown versions = **0**
- [ ] New writes still produce v2 (confirmed from counts, not configuration)
- [ ] Application decrypt paths succeed for a representative credential, tool header and
      assistant secret
- [ ] Integration suite passes
- [ ] Every pre-cutover node is gone, and a preflight taken afterwards still shows zero v1

Then, and only then:

```bash
npm run rotate:key -- verify 1
```

`verify` is a **necessary** condition, not a sufficient one. It refuses if the version is still
in use, is the active write version, or if any row has an unknown or missing version — but it
cannot know whether your old nodes are gone or your smoke tests passed.

---

## Phase E — retire v1

These are two separate steps, and the order matters. Prove the system runs without the key
**before** the key stops existing.

### E1 — remove v1 from configuration (reversible)

1. Confirm a database recovery point exists and is restorable.
2. Move the v2 material into the master-key variable and declare its version. `CREDENTIAL_KEYRING`
   becomes empty, so version 1 no longer exists anywhere:
   ```
   CREDENTIAL_MASTER_KEY_BASE64=<v2 material>
   CREDENTIAL_MASTER_KEY_VERSION=2
   CREDENTIAL_KEYRING=
   CREDENTIAL_ACTIVE_KEY_VERSION=2
   ```
   **Do not renumber the data.** Rows keep saying `key_version = 2` and the ring now says the
   master key *is* version 2, so they agree. Changing which number the data uses is a different
   and far more dangerous operation, and nothing in this procedure requires it.
3. Restart **all** application processes, including runtime workers. A process still holding v1
   in memory will keep working and hide the fact that the key is gone.
4. Prove a clean boot on every process.
5. Exercise every encrypted domain: open a credential, a tool with headers, an assistant with a
   server-URL secret, and trigger one outbound signed webhook.
6. Run `preflight` and confirm `loaded key versions` is now `2` alone.
7. Run the integration suite.

**Rollback is still possible here**: redeploy v1 into the keyring.

### E2 — destroy v1 (irreversible)

> ### DO NOT DESTROY V1 UNTIL ALL OF THESE HOLD
> - zero v1 references across all nine domains
> - zero unknown-version and zero missing-version rows
> - the application has restarted **without** v1 and booted cleanly
> - encrypted-domain smoke tests pass without v1 loaded
> - a confirmed, restorable recovery point exists
>
> After this step, any data or backup that still requires v1 is permanently unreadable.
> Restoring a database backup taken **before** Phase C completed will require v1.

Destroy the key material according to the secret-management policy.

---

## Emergency branches

| Condition | Action |
|---|---|
| Unknown key version reported | Stop the migration. Retire nothing. Investigate configuration and data provenance — a key was retired early, or a database was restored beside the wrong keyring |
| Decrypt failure on a row | Stop that domain. Ciphertext is preserved and nothing is rewritten. Do not auto-retry |
| High `skippedConcurrent` | Safe. Concurrent tenant edits are winning, as designed. Re-run until it converges; investigate if it never does |
| New v1 row after cutover | An old or misconfigured process is still writing. Locate it before proceeding to Phase D |
| Boot fails after a keyring change | The keyring is missing its active key, holds a duplicate version, or has bad material. The message names which; fix configuration and restart |

---

## This runbook does not close the security incident

Re-encrypting a stored secret under a new key protects it **going forward**. It does not undo a
disclosure.

The Liquid template LFI (`a220145`) could read `backend/.env`, which held the master key. If an
attacker read it and also holds a database dump, **every secret in it was already decryptable**.
Re-encrypting those same values under v2 does not change that.

Still required, independent of this procedure — see `docs/SECURITY_INCIDENT_LIQUID_LFI.md`:

- **Rotate tenant provider credentials at their providers.** This is the highest-value action
  and depends on nothing here. A provider API key read during the LFI window is compromised
  until that provider issues a new one
- Rotate `DASHBOARD_GATEWAY_SHARED_SECRET` (both sides together — a mismatch fails closed)
- Rotate `AUTH_LOGIN_THROTTLE_KEY_SECRET` (resets throttle buckets; do it at a quiet moment)
- Rotate the database password (requires `ALTER ROLE` and the env change as one operation)
- Decide whether to revoke active dashboard sessions. Sessions are database-backed, so this is a
  database operation and an independent decision — not something key rotation does for you

Where practical, rotate the provider credentials **after** Phase B has cut writes to v2, so the
replacement secrets are protected by the new key from the moment they are stored.
