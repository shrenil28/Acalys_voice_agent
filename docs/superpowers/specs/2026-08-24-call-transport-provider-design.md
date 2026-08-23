# CallTransportProvider boundary + dispatch orchestrator

Status: approved design, ready for implementation plan.
Scope: Phase 1B "transport abstraction" micro-slice (repo docs call it 1B.2.2B), per the constitution's Phase 1B sequence: `... dispatcher heartbeat/reclaim/retry/completion -> transport abstraction`. Real LiveKit/SIP integration is explicitly out of scope (constitution Phase 7/8); this slice only introduces the provider-neutral boundary and a deterministic stub adapter.

## Why

`CallDispatcherService` (claim/admission/heartbeat/expiry-recovery/retry/dead-letter/cancellation) is complete and tested against real PostgreSQL. Nothing in-process currently performs "dispatch" against a transport — that's left to an unspecified external caller. Per the constitution (6.3/6.4, 16.7), provider-specific logic must sit behind an explicit `CallTransportProvider` contract so the Call domain never becomes a Twilio/LiveKit service directly.

## Non-goals

- No real LiveKit/SIP/Twilio adapter. Only the interface + a deterministic stub.
- No callback/webhook ingress. `getStatus()` is polling-only in this slice.
- No BullMQ-backed job scheduling. The orchestrator loop is a plain self-scheduling in-process timer; BullMQ-backed durable jobs are a separate, later roadmap phase (constitution Phase 2).
- No re-adoption of already-dispatched work after an orchestrator process crash. That Call correctly stays `dispatched`/capacity-held in Postgres (existing invariant, unchanged) but is not rediscovered by a restarted process in this slice. Closing this gap requires either a real provider with durable external state to reconcile against, or a dedicated operator-authority reclaim capability — both explicitly deferred.
- No automatic `transport.cancel()` invocation from the orchestrator in this slice (see "Cancellation" below) — the interface method exists for forward compatibility and the stub implements it for future tests, but nothing calls it yet.

## Interface

`src/modules/calls/call-transport-provider.ts`:

```ts
export type TransportIdempotencyCapability = "guaranteed" | "best_effort" | "unsupported";

export type TransportDispatchInput = {
  attemptId: string;
  callId: string;
  orgId: string;
  providerIdempotencyKey: string; // call-scoped, stable across attempts (existing callExecutionIdempotencyKey)
  runtime: DispatchClaim["runtime"];
};

export type TransportDispatchResult =
  | { outcome: "dispatched"; providerDispatchId: string }
  | { outcome: "failed"; retryable: boolean; code: string; message: string }
  | { outcome: "ambiguous" }; // the transport call itself errored/timed out; real-world side-effect state unknown

export type TransportStatusResult =
  | { status: "in_progress" }
  | { status: "completed"; endedReason: string }
  | { status: "failed"; retryable: boolean; code: string; message: string }
  | { status: "not_found_definitive" } // provider authoritatively has no record of this dispatch
  | { status: "unknown" }; // provider is eventually consistent / can't currently give an authoritative answer

export type TransportCancelResult =
  | { outcome: "cancelled" }
  | { outcome: "already_terminal" }
  | { outcome: "not_found" };

export interface CallTransportProvider {
  readonly capabilities: { idempotentDispatch: TransportIdempotencyCapability };
  dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult>;
  getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult>;
  cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult>;
}
```

Only `not_found_definitive`, sustained past a bounded threshold, may drive a definitive local failure. `unknown` never does, no matter how long it persists in this slice — it is treated like `in_progress` for looping purposes, with an observability-only warning log past a configurable max-unconfirmed-dwell time (no destructive action).

Adapters own translating provider-specific (possibly eventually-consistent) semantics into this canonical set. The dispatcher/orchestrator never interprets provider-specific status codes directly.

## Durable dispatch-intent marker

New column on `call_dispatch_attempts`: `transport_dispatch_attempted_at timestamptz`, NULL until set. Set exactly once, immediately before the orchestrator calls `transport.dispatch()`, via a new dispatcher method:

```ts
recordTransportDispatchIntent(orgId: string, jobId: string, leaseToken: string, now?: Date): Promise<void>
```

Same lease-ownership-locking pattern as `heartbeat`/`acknowledgeDispatched` (`lockOwnershipTx`). New migration adds:
- the column;
- a trigger making it immutable once set (mirrors the existing ack-authority trigger from migration 0017 — `NEW.transport_dispatch_attempted_at IS DISTINCT FROM OLD...` only legal from NULL to a value, never after);
- a CHECK/trigger that it can only be set while `state = 'leased'`.

This distinguishes, durably and observably, "claimed but no external side effect attempted" from "external side effect may have occurred" — independent of any in-memory orchestrator state, and survives a crash for incident-response purposes even though this slice does not act on it automatically for already-dispatched work.

## Stub adapter

`src/modules/calls/adapters/stub-call-transport-provider.ts`. Configurable per-key outcome scripts (success / retryable-failure / non-retryable-failure / ambiguous / timeout / not-found sequences) for deterministic tests; defaults to "succeed shortly after dispatch" when unscripted, so it's usable standalone too. `capabilities.idempotentDispatch = "guaranteed"` by default (configurable per test, since real adapters will vary and the orchestrator logic must be exercised against all three capability levels).

## Orchestrator

`src/modules/calls/call-dispatch-orchestrator.service.ts`. `runOnce(workerId)` does one full deterministic pass (this is what tests call directly — no timers in tests). `start()`/`stop()` wrap it in a non-overlapping self-scheduling `setTimeout` chain (never a raw `setInterval`, so a slow tick can never overlap the next one). Multiple instances (multiple processes/pods, distinct `workerId`s) run concurrently by design; PostgreSQL row-locking (already proven under the dispatcher's own concurrency tests) is the only coordinator, not this service.

In-memory per-instance in-flight map, bounded in two dimensions:
- `maxLocalInFlight` — total entries this instance will track at once; new claims stop once at capacity, freeing other instances to pick up slack via the existing fairness mechanism.
- `maxConcurrentPerTick` — bounded parallelism (`Promise.allSettled` over batches) when heartbeating/polling the in-flight set each tick, so one tick never fires thousands of simultaneous external calls.

```ts
type InFlightEntry = {
  attemptId: string; jobId: string; orgId: string; callId: string;
  leaseToken: string; providerIdempotencyKey: string;
  confirmed: boolean; providerDispatchId: string | null;
  consecutiveNotFoundDefinitive: number; unconfirmedSinceMs: number;
};
```

`runOnce()` order:

1. `recoverExpired()` (existing, unchanged).
2. For each in-flight entry, bounded-concurrency: `heartbeat()` first (cheap, keeps the lease alive before the potentially-slow poll). **If heartbeat is rejected as stale/expired, this entry is silently dropped from local tracking and nothing else happens — no `transport.cancel()` call, no inference about why.** (See "Cancellation" below for why.) Otherwise, `getStatus()`:
   - not `confirmed` (ambiguous/unconfirmed dispatch): resolve via the capability-aware logic below.
   - `confirmed`: `completed` → `reportCompletion()`; `failed` → `reportFailure()`; `in_progress`/`unknown` → keep tracking; `not_found_definitive` past the bounded threshold → `reportFailure()` with a distinct code (e.g. `transport_status_lost_after_dispatch`, `retryable: false` — a confirmed dispatch disappearing is treated as needing visible dead-letter/operator attention, not a silent retry that could double-call a customer).
   - Any dispatcher-side rejection while acting on a resolved status (stale/conflict) is treated as "already resolved elsewhere" — drop from tracking, no error surfaced to the loop.
3. Claim new work, bounded to remaining local headroom (`maxClaimsPerTick`, further capped by `maxLocalInFlight - currentSize`). For each claim:
   - **Capability-aware redispatch guard**: immediately after `claimNext()` returns (new attempt already committed at sequence N), a new read-only dispatcher method `getPrecedingAttemptTransportState(orgId, jobId, sequence)` returns the sequence-`N-1` attempt's `{ transportDispatchAttempted: boolean; state }` if one exists (plain `SELECT`, no lock needed — that row is already terminal/immutable by the time it could have been reclaimed). If it has `transportDispatchAttempted === true` and `state === 'expired'` (i.e., it was reclaimed by `recoverExpired()` while its external dispatch outcome was never confirmed) **and** `provider.capabilities.idempotentDispatch === "unsupported"`: do **not** call `dispatch()`. Immediately call `reportFailure(..., { code: "transport_reconciliation_required", retryable: false })` instead, which dead-letters the Call through the existing failure path — visible, not silent.
   - Otherwise: `recordTransportDispatchIntent()`, then `transport.dispatch()`.
     - `dispatched` → `acknowledgeDispatched()`, add to in-flight set as `confirmed: true`.
     - `failed` → `reportFailure()` immediately, never tracked.
     - `ambiguous` → add to in-flight set as `confirmed: false` (unconfirmed); resolved on subsequent ticks.

**Ambiguous resolution (unconfirmed entries), capability-aware:**
- `guaranteed`: on the next tick, `getStatus()`; `in_progress`/`completed` with a `providerDispatchId` → `acknowledgeDispatched()` (then continue normally / `reportCompletion()`); `failed` → `reportFailure()`; `not_found_definitive` past the bounded threshold → `reportFailure()` (retryable, since a future attempt redispatching under `guaranteed` is safe by the provider's own contract); `unknown` → keep waiting.
- `best_effort`: same resolution logic as `guaranteed` for the *original* still-leased attempt (nothing changes about resolving the ambiguity itself). The difference only applies to a **future** attempt after this one expires unresolved: before that future attempt's `dispatch()` call, first issue one `getStatus()` precheck; only proceed to `dispatch()` if that precheck comes back `not_found_definitive` or `unknown`. If it comes back `in_progress`/`completed`, reconcile against the *original* dispatch instead of creating a new one.
- `unsupported`: identical resolution logic for the original attempt. A future attempt is blocked entirely by the capability-aware redispatch guard in step 3 above — no automatic redispatch, ever; the Call dead-letters with `transport_reconciliation_required`.

If the process dies before an ambiguous outcome resolves, the lease eventually expires and the existing `recoverExpired()` reclaims it exactly as today (no dispatcher-side change) — it is the *orchestrator's* capability-aware guard above, not the dispatcher, that prevents an unsafe redispatch on the next claim.

## Cancellation

`transport.cancel()` is defined on the interface and implemented by the stub (so it's testable and ready), but **the orchestrator never calls it automatically in this slice.** Rationale: the only signal available to a live orchestrator that it has lost the ability to keep managing an attempt is a stale/expired rejection from `heartbeat`/`reportCompletion`/`reportFailure` — and that signal is not reliably attributable. It can mean "this Call was legitimately cancelled" (safe to notify the transport) but it can also mean a different, now-legitimate owner is actively managing the same external execution — calling `cancel()` in that case would kill a call another worker correctly dispatched. Distinguishing these safely requires the same authoritative re-verification/fencing capability already deferred for crash re-adoption. Building a half-safe version now (e.g., inferring cancellation from the rejection code) is exactly the hazard being avoided. This is documented as a deferred item alongside crash re-adoption, to be closed together once real provider reconciliation exists.

## Production fail-closed scope

The stub must never silently run in production, but only when it would actually matter: a control-plane-only deployment (API server, `DISPATCH_ORCHESTRATOR_ENABLED=false`) must still boot in production even with no real provider configured. So the check is not in the DI factory (which always constructs the stub harmlessly) but in the orchestrator's own startup path: if `NODE_ENV === "production"` and `DISPATCH_ORCHESTRATOR_ENABLED === true` and the configured provider identifies itself as the stub (`provider.kind === "stub"`), refuse to start — hard failure at the point execution would actually begin, not at unrelated API-only boot.

## Config (new, zod-validated, bounded, matching existing `env.ts` conventions)

- `DISPATCH_ORCHESTRATOR_ENABLED` (bool, default false)
- `DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS` (bounded int, default e.g. 2000)
- `DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK` (bounded int, default e.g. 10)
- `DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT` (bounded int, default e.g. 200)
- `DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK` (bounded int, default e.g. 20)
- `DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS` (bounded int, default e.g. 30000)
- `DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD` (bounded int, default e.g. 3)
- `DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS` (bounded int, observability-only warning threshold, default e.g. 300000)

## Testing plan

New integration test file(s) using the existing `harness`/`dispatcher-phase1b21` pattern, driving `runOnce()` directly (deterministic, no timers) against real PostgreSQL + the stub adapter:

- happy path: claim → dispatch → ack → poll → complete;
- retryable and non-retryable immediate dispatch failure;
- ambiguous dispatch resolving to `completed`, to `failed`, and to bounded `not_found_definitive` → failure, under all three capability levels;
- capability-gated redispatch guard: `unsupported` capability blocks a second `dispatch()` call after an unresolved-ambiguous prior attempt expired, dead-lettering with `transport_reconciliation_required` instead;
- `guaranteed`/`best_effort` capability allows a safe redispatch after the same scenario, with `best_effort` issuing the `getStatus()` precheck first;
- two concurrent orchestrator instances racing `runOnce()` on the same backlog: no double-dispatch, no double-processing of the same in-flight entry;
- stale-rejection handling never invokes `transport.cancel()` (assert the stub records zero cancel calls across a scenario where a Call is cancelled out from under a stale-heartbeat instance);
- production fail-closed check: orchestrator refuses to `start()` under `NODE_ENV=production` + `DISPATCH_ORCHESTRATOR_ENABLED=true` + stub adapter; API-only boot (`DISPATCH_ORCHESTRATOR_ENABLED=false`) succeeds under the same conditions;
- `transport_dispatch_attempted_at` immutability/lease-gating direct-SQL tampering tests, matching the existing invariant-test style in `call-dispatch-claim-sql-invariants.e2e.spec.ts`.

Unit tests for pure logic (capability-gated guard decision, canonical status bounded-threshold logic) plus the full integration suite above. Lint/typecheck/build/`git diff --check` must stay clean per existing project conventions.
