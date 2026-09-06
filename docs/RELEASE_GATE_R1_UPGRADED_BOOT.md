# Release Gate R1 — upgraded-database boot

The blocker carried from C.4D: the application appeared unable to boot against a legitimately
upgraded database, while direct schema reads were green.

**Result: not a product defect.** The real application boots against every database shape. The
failure was in the probe, and the investigation still produced two findings worth keeping.

---

## What was actually wrong

The probe ran the app through `tsx`. Under that loader the module graph resolves in a different
order, and Nest failed with:

```
Nest can't resolve dependencies of the RecordingCoordinatorService
(?, Symbol(RUNTIME_RECORDING_PROVIDER), Symbol(RECORDING_STORAGE))
argument at index [0] is undefined at runtime
```

Index 0 is `Database` — the signature of a circular import resolving to `undefined`. Production
does not run through `tsx`; it runs `node dist/main.js` from the `tsc` build, where the same graph
resolves correctly. The integration suite, which boots `AppModule` in every one of its 62 files,
was never affected either.

The earlier "silent exit with no error" had a duller cause still: the first probe lived in `/tmp`,
where `@nestjs/core` does not resolve, so it died before reaching any application code.

> A boot harness that does not run the way production runs is not a boot test. It answered a
> question nobody was asking, and did it in a way that looked like a real defect for two rounds.

**Worth watching, not yet actionable:** an import cycle benign under `tsc` output but fatal under
`tsx` is a fragile equilibrium. It is not a live defect and is not being "fixed" speculatively,
but it is recorded here so that a future loader or bundler change has a documented starting point.

---

## Boot shapes proven

Every one against the compiled production artifact, `node dist/main.js`.

| Shape | Result |
|---|---|
| Brand-new empty database, 52 migrations applied | **BOOTS** — `readyz` 200 |
| Pre-C.4D populated database, upgraded `0049` → `0052` | **BOOTS** — `readyz` 200 |
| Restart against the same upgraded database | **BOOTS** — second migration run applies 0, reports 52 known |

`readyz` reports `postgres: ok, redis: ok` in each case.

## Application smoke, live over HTTP

Against the upgraded database, through the running server rather than a test harness:

```
signup                        201
create assistant              201
publish assistant             200
create Call                   201   (stamped arrival_truth_version = 1)
read Call back                200
list Calls                    200
readyz                        200
```

---

## The one real finding: migrations are not applied at boot

Creating a Call failed with `INTERNAL_ERROR` until `0052` was applied by hand:

```
Failed query: insert into "call_runtime_resolutions" (... "arrival_truth_version" ...)
```

The database was at `0051` while the code expected `0052`. That is correct behaviour for the
application — it does not migrate itself — but it makes the deployment ordering a hard
requirement rather than a convention:

```
deploy sequence
  1. run migrations to head
  2. THEN start or restart application processes
```

Starting first yields a running, healthy-looking service — `readyz` returns 200, because the
connection is fine — that fails on the first write touching a new column. A health check does not
catch it.

---

## Scope: what this gate does and does not clear

This closes the **C.4D → C.9 runtime and migration line**. It is not a statement that the platform
is production-complete. Still outstanding, independent of this gate:

```
provider-backed realtime end-to-end        NOT EXERCISED
deployment-time key/credential rotation    WRITTEN, NEVER EXECUTED  (docs/RUNBOOK_ENCRYPTION_KEY_ROTATION.md)
remaining parity and analysis work         OPEN
```

---

## Architectural lessons retained

Carried forward because they are design rules, not incidental bugs:

```
memberName is not Call-wide identity
  -- unique inside one node, and a Call now spans several

arrival_truth_version must be explicit, never inferred
  -- inferring from "does this Call own arrivals" lets a future write regression
     pass as a historical Call

a prepared boundary is not an active destination
  -- it records an attempt, not a transition

artifact presence is not structural truth
  -- every producer can be legitimately switched off

synchronous `this.active` is valid only where proven equivalent to the exact
frozen, arrival-authorized transfer
  -- one source of truth, not one I/O pattern
```
