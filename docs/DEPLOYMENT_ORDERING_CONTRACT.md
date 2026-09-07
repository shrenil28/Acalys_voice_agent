# Deployment ordering contract

What has to happen, in what order, for a deploy to be safe. Release Gate R2.

---

## The failure this exists to prevent

Found by R1, in production shape rather than by reasoning:

```
database schema behind application
  -> readyz returned 200        (PostgreSQL and Redis were both reachable)
  -> first write touching a new column failed with INTERNAL_ERROR
```

An orchestrator sees a healthy pod and sends it traffic. Nothing in a dependency-reachability
check can catch this, because the dependency genuinely is reachable.

Readiness now means **this process can serve correctly**, not **its dependencies answered**.

---

## The ordering

```
1. run migrations to head          (a job, never inside an application process)
2. verify: applied == expected
3. start or restart API and worker processes
4. traffic arrives only after readyz returns 200
```

Steps 3 and 4 are separate, and step 4 is now enforced by the application rather than assumed.
Processes started before step 1 finishes are **safe** — they stay alive, refuse readiness, and
become ready on their own once the migrations land. Verified without a restart.

Applications never migrate themselves. A process that migrated on boot would race every other
replica during a rolling deploy, and the one that lost would be applying DDL underneath live
traffic.

---

## What readiness reports

| State | Meaning | readyz |
|---|---|---|
| `compatible` | applied set equals the set this build ships | **200** |
| `behind` | this build has migrations the database lacks | **503** |
| `ahead` | the database has migrations this build does not know | **503** |
| `unreadable` | no migration ledger at all | **503** |

`ahead` fails closed too, and not for symmetry: during a rolling deploy an old process meeting an
already-migrated database is exactly where a write can hit a constraint the running code has never
heard of. Refusing traffic is recoverable; serving it is not.

The refusal body names the state, the counts and the missing filenames:

```json
{"status":"unavailable",
 "checks":{"postgres":"ok","redis":"ok","schema":"behind"},
 "schema":{"state":"behind","expected":52,"applied":51,
           "missing":["0052_call_arrival_truth_version.sql"]}}
```

That detail is deliberate. The status is set on the reply rather than thrown, because the
application's error filter flattens a thrown payload into a generic `HTTP_ERROR` — and an operator
whose deployment is stuck needs to read *why* it is not ready.

The body carries states, counts and migration filenames only. The probe is unauthenticated, so it
is a disclosure surface, and a test asserts no connection details or secrets appear in it.

---

## Liveness and readiness are separate

```
livez   the process is running
readyz  the process should receive traffic
```

A process refusing readiness because its schema is behind is **alive and correctly not ready**.
Failing liveness there would restart it in a loop that fixes nothing — the database is what needs
to change, not the process.

Configure orchestration accordingly: liveness restarts a hung process; readiness gates traffic.
Wiring readiness into the liveness probe reintroduces the crash loop this separation avoids.

---

## Rolling deploys and mixed versions

```
old code + old schema     ready
old code + new schema     NOT ready   (ahead)
new code + old schema     NOT ready   (behind)
new code + new schema     ready
```

A migration that both versions tolerate is therefore the only kind that keeps a rolling deploy
fully available. For anything else, expect a window where one side refuses traffic — which is the
correct outcome, and is now visible rather than silent.

---

## Verification

```bash
# the compiled artifact, the way production runs it
scripts/release/compiled-boot-gate.sh <database-name> [port]
```

That script exists because R1 spent two rounds chasing a failure that lived only in a `tsx`-based
probe, where the module graph resolves differently. **A TypeScript-loader approximation is not a
boot test.**

Proven against the real artifact:

```
fresh database                       livez 200   readyz 200
upgraded populated database          livez 200   readyz 200
restart, same upgraded database      migration no-op, boots clean
database one migration behind        livez 200   readyz 503   diagnostic names the migration
migrations applied while running     readyz 200  without a restart
```
