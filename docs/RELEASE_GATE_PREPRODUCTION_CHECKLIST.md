# Pre-production gate — what only a real environment can prove

Release Gate R2, parts D and E. Everything here is **deliberately not simulated**. A rotation
rehearsal against a throwaway database proves the tooling; it does not prove the deployment. A
provider test against a fake adapter proves the code path; it does not prove the provider.

Both are blocked on a real environment and real credentials, not on effort.

> **No secret material belongs in a chat transcript, a commit, a ticket, or a log.** Generate keys
> where they will live. Everything below is designed so the evidence is counts, states and
> identifiers — never values.

---

## D — encryption key rotation, executed

The procedure is written and unexecuted: `docs/RUNBOOK_ENCRYPTION_KEY_ROTATION.md`. The tooling is
built and tested (`npm run rotate:key`), and nine encrypted domains are registered — ten now,
since `phone_number_provider_secret` joined them. What has never happened is a real rotation.

### Before starting

- [ ] A restorable database recovery point exists, and the restore has actually been tested
- [ ] The environment owner is identified and available for the whole window
- [ ] `npm run rotate:key -- preflight` runs clean and its counts are recorded as the baseline
- [ ] Registry completeness test passes (`encryption-rotation.e2e.spec.ts`) — proves the inventory
      covers every encrypted column the schema has, not just the ones someone remembered

### Phase B — introduce v2, cut writes

- [ ] v2 generated through the approved secret-management process, 32 bytes, base64
- [ ] Both keys deployed, v1 still active; clean boot confirmed
- [ ] Existing rows still decrypt — open one credential and one tool in the dashboard
- [ ] `CREDENTIAL_ACTIVE_KEY_VERSION=2`, restart, clean boot
- [ ] **New writes land on v2, confirmed from `preflight` counts and not from configuration**
- [ ] ABORT if preflight reports unknown versions or rows missing a key version

### Phase C — re-encrypt

- [ ] `npm run rotate:key -- backfill 1 100`, repeated until it reports zero
- [ ] `skippedConcurrent` understood as tenants winning, not as failure
- [ ] ABORT a domain on any decrypt failure; ciphertext is preserved, do not retry blindly

### Phase D — prove retirement is safe

- [ ] All ten domains report v1 = 0
- [ ] Zero rows with unknown or missing key versions
- [ ] Every pre-cutover node is gone, and a preflight taken *afterwards* still shows zero v1
- [ ] `npm run rotate:key -- verify 1` passes — necessary, not sufficient

### Phase E — retire

- [ ] E1: v1 removed from configuration, all processes restarted, every encrypted domain exercised
- [ ] E2: destroy v1 **only** after the abort gates in the runbook all hold

### Independent of rotation

Re-encrypting a leaked secret under a new key protects it going forward. It does not undo a
disclosure.

- [ ] Tenant provider credentials rotated **at their providers** — the highest-value action, and
      it depends on nothing above
- [ ] `DASHBOARD_GATEWAY_SHARED_SECRET` rotated (both sides together; a mismatch fails closed)
- [ ] `AUTH_LOGIN_THROTTLE_KEY_SECRET` rotated (resets throttle buckets; pick a quiet moment)
- [ ] Database password rotated
- [ ] Dashboard session revocation decided explicitly — sessions are database-backed, so this is a
      separate decision that key rotation does not make for you

---

## E — provider-backed realtime

Every provider is currently exercised through a deterministic double. That is the right way to
test the *runtime's* decisions, and it says nothing about the provider.

`GET /capabilities` reports what a deployment can actually do, as distinct from what it has code
for. Start there: it should list **no blockers** before any of the below is attempted.

```
realtime_provider_not_configured     LiveKit credentials absent
recording_storage_not_implemented    object storage absent
recording_egress_unavailable         egress not configured
```

### Media path

- [ ] Web Call: participant joins, audio flows both ways
- [ ] Inbound phone Call through a real number
- [ ] Outbound phone Call to a real number
- [ ] Agent dispatch created and torn down; no orphaned rooms after termination

### Squad handoff, against real media

Each with audio actually continuing across the transfer:

- [ ] saved → saved
- [ ] saved → transient
- [ ] transient → transient
- [ ] dynamic → Assistant
- [ ] dynamic → saved Squad

### Artifacts, end to end

- [ ] Recording produces a retrievable object, and the segment model matches what the provider did
- [ ] A member with recording disabled genuinely pauses capture; the next member resumes it
- [ ] Transcript and logging follow the active member, independently of recording
- [ ] A Call whose members all disable every producer still yields correct structural truth

### Provider failure, deliberately induced

The cases the doubles model, now against a provider that can really do them:

- [ ] Recording start accepted but the response lost — no duplicate segment on retry
- [ ] Recording stop accepted then the connection dropped
- [ ] Provider forgets an operation (short retention) — reconciliation reports honestly
- [ ] Provider unreachable mid-Call — the Call survives; the artifact records the failure
- [ ] Call terminates while a provider operation is still in flight

### Cleanup

- [ ] No rooms, dispatches or egress jobs outlive their Call
- [ ] Terminalization is idempotent under repeated reconciliation

---

## What "green" means here

```
D complete   a rotation has actually been executed, evidenced by preflight counts
             before and after, with v1 destroyed only behind its abort gates

E complete   /capabilities reports no blockers, and every case above passed
             against real providers rather than doubles
```

Until both hold, the platform is **not** production-complete, however green the repository is.
That distinction is the reason this file exists separately from the R1 and R2 ledgers: those
gates closed the runtime and deployment lines, and neither of them can close these.
