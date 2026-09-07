# Release Gate R2 — deployment safety

What R2 closed, what it found, and what it deliberately does not claim.

---

## The failure R2 exists to remove

From R1, in production shape rather than by reasoning:

```
database schema behind application
  -> readyz 200          PostgreSQL and Redis were both reachable
  -> first write failed  INTERNAL_ERROR on a new column
```

An orchestrator sees a healthy pod and sends it traffic. No dependency-reachability check can
catch this, because the dependency genuinely is reachable.

**Readiness now means "this process can serve correctly", not "its dependencies answered."**

---

## Status

| Part | Item | Status |
|---|---|---|
| A | Schema compatibility gate | **CLOSED** — `c439068` |
| B | Deployment ordering contract | **CLOSED** — `docs/DEPLOYMENT_ORDERING_CONTRACT.md` |
| C | Compiled-artifact boot gate | **CLOSED** — `scripts/release/compiled-boot-gate.sh` |
| F | Operational failure modes | **CLOSED** — `d96de9e` |
| D | Key rotation executed | **DEFERRED** — `docs/RELEASE_GATE_PREPRODUCTION_CHECKLIST.md` |
| E | Provider-backed realtime | **DEFERRED** — same |
| G | Regression + ledger | this document |

---

## What the gate does

```
compatible    applied set equals what this build ships     readyz 200
behind        this build has migrations the database lacks readyz 503
ahead         the database has migrations this build lacks readyz 503
unreadable    no migration ledger at all                   readyz 503

postgres or redis unavailable                              readyz 503
anything above                                             livez  200
```

`ahead` refuses for a reason, not for symmetry: in a rolling deploy an old process meeting an
already-migrated database is exactly where a write hits a constraint the running code has never
heard of. Refusing traffic is recoverable; serving it is not.

Liveness stays 200 throughout. A process refusing readiness because its schema is behind, or
because a dependency is down, is alive and correctly not ready — failing liveness there restarts
it in a loop that cannot fix either condition.

Readiness is evaluated per request, not latched at startup, so a process that starts before the
migration job finishes becomes ready on its own. Verified without a restart.

---

## Two defects found by building the gate

Both were found by checking *how* something passed, not *that* it passed.

### 1. A dependency outage reported 500

The healthcheck rejection propagated to the error filter. That contradicts the route's own
documented contract — `phase1-openapi` already declares `503 Dependency unavailable` — and
misdirects an operator at the worst moment: a 500 says *this build is broken* and pages whoever
shipped it, a 503 says *a dependency is down, hold traffic*.

Caught because the first assertion was `.not.toBe(200)`, which a 500 satisfies. Tightening it to
`.toBe(503)` exposed it.

### 2. Concurrent phone-number registration reported 500

The handler caught `phone_numbers_registered_number_uidx`, but the violation is raised by
`phone_numbers_org_number_uidx` from `0011`, which is strictly broader — `(org_id, number) WHERE
number IS NOT NULL` — and wins the race. The database invariant always held; only the translation
was missing, and the sequential path never reaches an index because a pre-check catches it first.

---

## Disclosure surface

`readyz` is unauthenticated, so its body is a disclosure surface. It carries states, counts and
migration filenames only. Tests assert that neither a connection string nor a driver error message
reaches it, including when the injected failure deliberately contains one.

---

## The 401, resolved

An intermittent `401` appeared in two full runs, in different suites. Two hypotheses were tested
and **both were wrong**:

- the signup rate limiter is registered in `main.ts` and **not** in the test app
- `test:integration` already runs `--no-file-parallelism`, so files are sequential

Neither mechanism exists in the test path. The failures occurred while source files were being
edited mid-run; a full run on a stable tree is green, and every suite passes alone. Recorded as
**edit-during-run interference**, with the disproof of both hypotheses as the evidence rather than
the green run alone.

---

## Baseline

```
npm run test:integration     64 files / 746 tests / exit 0
npm run test:unit           856 tests
npm run lint                clean
tsc --noEmit                clean
compiled boot gate          fresh, upgraded, restarted, behind, recovered
```

---

## What R2 does not claim

R2 closes the deployment-safety line. It does not make the platform production-complete.

```
key rotation executed          NEVER RUN
provider-backed realtime       NEVER EXERCISED
```

Both need a real environment and real credentials, and both are specified in
`docs/RELEASE_GATE_PREPRODUCTION_CHECKLIST.md`. A rotation rehearsal against a throwaway database
proves the tooling, not the deployment; a provider test against a double proves the code path, not
the provider.
