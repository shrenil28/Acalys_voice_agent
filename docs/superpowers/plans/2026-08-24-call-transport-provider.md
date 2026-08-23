# CallTransportProvider Boundary + Dispatch Orchestrator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Introduce the provider-neutral `CallTransportProvider` boundary and an in-process dispatch orchestrator that drives claimed dispatcher work through it end-to-end, with a deterministic stub adapter (no real LiveKit/SIP yet).

**Architecture:** A new durable `transport_dispatch_attempted_at` marker on `call_dispatch_attempts` (migration + trigger + two new `CallDispatcherService` methods) records external-side-effect intent before any transport call. A new `CallTransportProvider` interface (`dispatch`/`getStatus`/`cancel`, capability-gated idempotency, canonical bounded status outcomes) sits behind a DI token; `StubCallTransportProvider` is the only concrete implementation for now. `CallDispatchOrchestratorService` runs a non-overlapping self-scheduling loop (`runOnce()` for tests, `start()`/`stop()` for the app) that claims work via the existing dispatcher, drives it through the transport contract, and resolves ambiguous outcomes capability-aware.

**Tech Stack:** NestJS 11 + Fastify 5, Drizzle ORM, PostgreSQL 18, Vitest + real Postgres integration tests, Zod 4 for env config.

**Spec:** `docs/superpowers/specs/2026-08-24-call-transport-provider-design.md`

## Global Constraints

- No real LiveKit/SIP/Twilio adapter — interface + stub only.
- No callback/webhook ingress — `getStatus()` is polling-only.
- No BullMQ — plain self-scheduling `setTimeout` loop.
- No re-adoption of already-dispatched work after an orchestrator crash — documented gap, not solved here.
- No automatic `transport.cancel()` invocation from the orchestrator anywhere in this slice.
- Only `not_found_definitive`, past a bounded threshold, may drive definitive local failure. `unknown` never does.
- Production fail-closed check applies only when orchestrator execution is actually enabled (`DISPATCH_ORCHESTRATOR_ENABLED=true`), not to unrelated API-only boot.
- All backend work: `cd backend` first. Verification gates: `npm run lint`, `npm run typecheck`, `npm run build`, plus the relevant test files, must stay clean after every task.
- Follow existing conventions exactly: migration/trigger style from `backend/migrations/0016`-`0021_dispatch_*.sql`, dispatcher method style from `backend/src/modules/calls/call-dispatcher.service.ts`, test harness style from `backend/tests/helpers/dispatcher-phase1b21.ts` and `backend/tests/integration/call-dispatch-*.e2e.spec.ts`.

---

## Task 1: Durable transport-dispatch-intent marker (migration + schema)

**Files:**
- Create: `backend/migrations/0022_dispatch_transport_intent.sql`
- Modify: `backend/src/common/db/schema.ts` (`callDispatchAttempts` table, add column near `providerDispatchId`)
- Test: `backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts`

**Interfaces:**
- Produces: DB column `call_dispatch_attempts.transport_dispatch_attempted_at timestamptz`, immutable once set, settable only while the row's `state = 'leased'`. Drizzle field `transportDispatchAttemptedAt`.

- [ ] **Step 1: Write the migration**

```sql
-- backend/migrations/0022_dispatch_transport_intent.sql
-- Phase 1B.2.2B: durable, immutable, lease-authority-gated marker for "an external
-- transport dispatch side effect may have been attempted" -- independent of whether a
-- receipt (provider_dispatch_id via acknowledgeDispatched) was ever confirmed. This lets a
-- later claim on the same job distinguish "never attempted external dispatch" from
-- "external dispatch may have occurred" even after a crash, without relying on any
-- in-memory orchestrator state.

ALTER TABLE call_dispatch_attempts
  ADD COLUMN transport_dispatch_attempted_at timestamptz;

CREATE OR REPLACE FUNCTION enforce_dispatch_transport_intent_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.transport_dispatch_attempted_at IS DISTINCT FROM OLD.transport_dispatch_attempted_at THEN
    IF OLD.transport_dispatch_attempted_at IS NOT NULL THEN
      RAISE EXCEPTION 'transport dispatch intent is immutable once recorded' USING ERRCODE = '23514';
    END IF;
    IF NEW.transport_dispatch_attempted_at IS NOT NULL AND OLD.state <> 'leased' THEN
      RAISE EXCEPTION 'transport dispatch intent may only be recorded while the attempt is leased' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_transport_intent_authority_trigger
BEFORE UPDATE OF transport_dispatch_attempted_at ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_transport_intent_authority();
```

- [ ] **Step 2: Update the Drizzle schema to match**

In `backend/src/common/db/schema.ts`, inside the `callDispatchAttempts` table definition (around line 782), add the new column immediately before `providerDispatchId`:

```ts
    transportDispatchAttemptedAt: timestamp("transport_dispatch_attempted_at", { withTimezone: true, mode: "date" }),
    providerDispatchId: text("provider_dispatch_id"),
```

- [ ] **Step 3: Run migrations against the test database and confirm no errors**

```bash
cd backend
npm run typecheck
```

Expected: PASS (migrations run automatically via `recreateTestDatabase()` in the integration test harness; typecheck confirms the schema edit compiles).

- [ ] **Step 4: Write the failing invariant test**

```ts
// backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts
import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2B transport dispatch intent invariants", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("rejects direct-SQL intent recording on a non-leased attempt and rejects mutation after it is set", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-invariants");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.transport-intent", { candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    const state = await dispatcherState(harness, call.id);
    expect(state.attempts[0].transport_dispatch_attempted_at).not.toBeNull();

    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = now(), updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.dispatcher.acknowledgeDispatched(tenant.orgId, claim!.jobId, claim!.leaseToken, "provider-x");
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = NULL, updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("recordTransportDispatchIntent is idempotent and rejects a wrong/expired lease token", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-idempotent");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.transport-intent-idem", { candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    const state = await dispatcherState(harness, call.id);
    expect(state.attempts).toHaveLength(1);

    await expect(
      harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, "wrong-token"),
    ).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });
  });
});
```

- [ ] **Step 5: Run the test to verify it fails**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts --no-file-parallelism
```

Expected: FAIL — `harness.dispatcher.recordTransportDispatchIntent is not a function`.

- [ ] **Step 6: Implement `recordTransportDispatchIntent` on `CallDispatcherService`**

In `backend/src/modules/calls/call-dispatcher.service.ts`, add this method (place it near `heartbeat`, after the `heartbeat` method definition):

```ts
  async recordTransportDispatchIntent(orgId: string, jobId: string, leaseToken: string, now = new Date()): Promise<void> {
    if (!Number.isFinite(now.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    await this.database.db.transaction(async (tx) => {
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
      if (ownership.attempt.transportDispatchAttemptedAt) return;
      await tx.update(callDispatchAttempts).set({
        transportDispatchAttemptedAt: ownership.authorityNow,
        updatedAt: ownership.authorityNow,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
    });
  }
```

- [ ] **Step 7: Run the test to verify it passes**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts --no-file-parallelism
```

Expected: PASS (2 tests).

- [ ] **Step 8: Run lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

Expected: all PASS.

- [ ] **Step 9: Commit**

```bash
git add backend/migrations/0022_dispatch_transport_intent.sql backend/src/common/db/schema.ts backend/src/modules/calls/call-dispatcher.service.ts backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts
git commit -m "feat(dispatcher): add durable transport-dispatch-intent marker"
```

---

## Task 2: Preceding-attempt transport-state read

**Files:**
- Modify: `backend/src/modules/calls/call-dispatcher.service.ts`
- Test: `backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts` (append)

**Interfaces:**
- Consumes: `callDispatchAttempts` table (Task 1).
- Produces: `CallDispatcherService.getPrecedingAttemptTransportState(orgId: string, jobId: string, sequence: number): Promise<{ transportDispatchAttempted: boolean; state: string } | null>`.

- [ ] **Step 1: Write the failing test**

Append to `backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts`:

```ts
  it("reads the preceding attempt's transport state, or null when there is none", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-preceding");
    const call = await createWebCall(harness, tenant);
    const first = await harness.dispatcher.claimNext("worker.transport-preceding-1", { leaseMs: 1_000, candidateOrganizations: 1 });
    expect(first?.callId).toBe(call.id);
    expect(await harness.dispatcher.getPrecedingAttemptTransportState(tenant.orgId, first!.jobId, 1)).toBeNull();

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, first!.jobId, first!.leaseToken);
    const { expireOwnershipLease } = await import("../helpers/dispatcher-phase1b21.js");
    await expireOwnershipLease(harness, first!.attemptId);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });

    const state = await (await import("../helpers/dispatcher-phase1b21.js")).dispatcherState(harness, call.id);
    await (await import("../helpers/dispatcher-phase1b21.js")).waitUntilDatabaseTime(harness, new Date(state.job.next_eligible_at));
    const second = await harness.dispatcher.claimNext("worker.transport-preceding-2", { candidateOrganizations: 1 });
    expect(second).toMatchObject({ callId: call.id, attempt: 2 });

    expect(await harness.dispatcher.getPrecedingAttemptTransportState(tenant.orgId, second!.jobId, 2)).toEqual({
      transportDispatchAttempted: true,
      state: "expired",
    });
  });
```

(Note: this test uses dynamic `import()` only to avoid re-declaring already-imported helpers inline in this snippet; when writing the real file, add `expireOwnershipLease`, `waitUntilDatabaseTime` to the top-level `import { ... } from "../helpers/dispatcher-phase1b21.js"` instead, matching the file's existing import block.)

- [ ] **Step 2: Run test to verify it fails**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts --no-file-parallelism
```

Expected: FAIL — `getPrecedingAttemptTransportState is not a function`.

- [ ] **Step 3: Implement the method**

In `backend/src/modules/calls/call-dispatcher.service.ts`, add near `recordTransportDispatchIntent`:

```ts
  async getPrecedingAttemptTransportState(orgId: string, jobId: string, sequence: number): Promise<{ transportDispatchAttempted: boolean; state: string } | null> {
    if (sequence <= 1) return null;
    const [row] = await this.database.db.select({
      state: callDispatchAttempts.state,
      transportDispatchAttemptedAt: callDispatchAttempts.transportDispatchAttemptedAt,
    }).from(callDispatchAttempts)
      .where(and(eq(callDispatchAttempts.orgId, orgId), eq(callDispatchAttempts.jobId, jobId), eq(callDispatchAttempts.sequence, sequence - 1)))
      .limit(1);
    if (!row) return null;
    return { transportDispatchAttempted: row.transportDispatchAttemptedAt !== null, state: row.state };
  }
```

- [ ] **Step 4: Run test to verify it passes; clean up the dynamic imports into proper top-level imports**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts --no-file-parallelism
```

Expected: PASS (3 tests). Before committing, replace the inline dynamic `import()` calls in Step 1's test with proper named imports at the top of the file (`expireOwnershipLease`, `waitUntilDatabaseTime`, `dispatcherState` already exist in `dispatcher-phase1b21.ts`).

- [ ] **Step 5: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 6: Commit**

```bash
git add backend/src/modules/calls/call-dispatcher.service.ts backend/tests/integration/call-dispatch-transport-intent-invariants.e2e.spec.ts
git commit -m "feat(dispatcher): read preceding attempt transport-dispatch state"
```

---

## Task 3: `CallTransportProvider` interface

**Files:**
- Create: `backend/src/modules/calls/call-transport-provider.ts`

**Interfaces:**
- Consumes: `DispatchClaim["runtime"]` type from `call-dispatcher.service.ts`.
- Produces: `CallTransportProvider`, `TransportDispatchInput`, `TransportDispatchResult`, `TransportStatusResult`, `TransportCancelResult`, `TransportIdempotencyCapability`, `CALL_TRANSPORT_PROVIDER` DI token — all consumed by Tasks 4, 5, 7, 8.

- [ ] **Step 1: Write the file**

```ts
// backend/src/modules/calls/call-transport-provider.ts
import type { DispatchClaim } from "./call-dispatcher.service.js";

export const CALL_TRANSPORT_PROVIDER = Symbol("CALL_TRANSPORT_PROVIDER");

export type TransportIdempotencyCapability = "guaranteed" | "best_effort" | "unsupported";

export type TransportDispatchInput = {
  attemptId: string;
  callId: string;
  orgId: string;
  providerIdempotencyKey: string;
  runtime: DispatchClaim["runtime"];
};

export type TransportDispatchResult =
  | { outcome: "dispatched"; providerDispatchId: string }
  | { outcome: "failed"; retryable: boolean; code: string; message: string }
  | { outcome: "ambiguous" };

export type TransportStatusResult =
  | { status: "in_progress" }
  | { status: "completed"; endedReason: string }
  | { status: "failed"; retryable: boolean; code: string; message: string }
  | { status: "not_found_definitive" }
  | { status: "unknown" };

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

- [ ] **Step 2: Verify it compiles**

```bash
cd backend
npm run typecheck
```

Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add backend/src/modules/calls/call-transport-provider.ts
git commit -m "feat(dispatcher): define the CallTransportProvider contract"
```

---

## Task 4: `StubCallTransportProvider` adapter

**Files:**
- Create: `backend/src/modules/calls/adapters/stub-call-transport-provider.ts`
- Test: `backend/tests/unit/stub-call-transport-provider.spec.ts`

**Interfaces:**
- Consumes: types from Task 3.
- Produces: `StubCallTransportProvider` class, consumed by Tasks 7 onward and by all orchestrator integration tests. Public test-scripting API: `scriptDispatch(key, script)`, `scriptStatus(key, script)`, `scriptCancel(key, script)`, plus inspectable `cancelCalls: Array<{providerIdempotencyKey, providerDispatchId}>` and `dispatchedKeys: Set<string>`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/unit/stub-call-transport-provider.spec.ts
import { describe, expect, it } from "vitest";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";

describe("StubCallTransportProvider", () => {
  it("defaults to a successful dispatch and immediate completion when unscripted", async () => {
    const stub = new StubCallTransportProvider();
    const result = await stub.dispatch({ attemptId: "a1", callId: "c1", orgId: "o1", providerIdempotencyKey: "k1", runtime: { assistantVersionId: "v", assistantVersion: "v1", toolVersions: [] } });
    expect(result).toMatchObject({ outcome: "dispatched" });
    const status = await stub.getStatus({ providerIdempotencyKey: "k1", providerDispatchId: (result as any).providerDispatchId });
    expect(status).toMatchObject({ status: "completed" });
  });

  it("replays a scripted dispatch outcome exactly once per configured key", async () => {
    const stub = new StubCallTransportProvider();
    stub.scriptDispatch("k2", { outcome: "ambiguous" });
    const result = await stub.dispatch({ attemptId: "a2", callId: "c2", orgId: "o1", providerIdempotencyKey: "k2", runtime: { assistantVersionId: "v", assistantVersion: "v1", toolVersions: [] } });
    expect(result).toEqual({ outcome: "ambiguous" });
  });

  it("advances through a scripted status sequence and holds on the final entry", async () => {
    const stub = new StubCallTransportProvider();
    stub.scriptStatus("k3", [{ status: "unknown" }, { status: "in_progress" }, { status: "completed", endedReason: "done" }]);
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "unknown" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "in_progress" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "completed", endedReason: "done" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "completed", endedReason: "done" });
  });

  it("records every cancel invocation and defaults to a cancelled outcome", async () => {
    const stub = new StubCallTransportProvider();
    const result = await stub.cancel({ providerIdempotencyKey: "k4", providerDispatchId: "d4" });
    expect(result).toEqual({ outcome: "cancelled" });
    expect(stub.cancelCalls).toEqual([{ providerIdempotencyKey: "k4", providerDispatchId: "d4" }]);
  });

  it("exposes its configured idempotency capability, defaulting to guaranteed", async () => {
    expect(new StubCallTransportProvider().capabilities).toEqual({ idempotentDispatch: "guaranteed" });
    expect(new StubCallTransportProvider({ idempotentDispatch: "unsupported" }).capabilities).toEqual({ idempotentDispatch: "unsupported" });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd backend
npx vitest run tests/unit/stub-call-transport-provider.spec.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement the stub**

```ts
// backend/src/modules/calls/adapters/stub-call-transport-provider.ts
import type {
  CallTransportProvider,
  TransportCancelResult,
  TransportDispatchInput,
  TransportDispatchResult,
  TransportIdempotencyCapability,
  TransportStatusResult,
} from "../call-transport-provider.js";

export type StubDispatchScript = TransportDispatchResult | (() => TransportDispatchResult);
export type StubStatusScript = TransportStatusResult[] | (() => TransportStatusResult);
export type StubCancelScript = TransportCancelResult | (() => TransportCancelResult);

// Deterministic, fully in-process CallTransportProvider for tests and for running the
// orchestrator standalone in development. Dev/test only -- see
// CallDispatchOrchestratorService.start(), which refuses to run against this adapter in
// production.
export class StubCallTransportProvider implements CallTransportProvider {
  readonly capabilities: { idempotentDispatch: TransportIdempotencyCapability };
  readonly cancelCalls: Array<{ providerIdempotencyKey: string; providerDispatchId: string | null }> = [];
  readonly dispatchedKeys = new Set<string>();

  private readonly dispatchScripts = new Map<string, StubDispatchScript>();
  private readonly statusScripts = new Map<string, StubStatusScript>();
  private readonly statusCallCounts = new Map<string, number>();
  private readonly cancelScripts = new Map<string, StubCancelScript>();

  constructor(options: { idempotentDispatch?: TransportIdempotencyCapability } = {}) {
    this.capabilities = { idempotentDispatch: options.idempotentDispatch ?? "guaranteed" };
  }

  scriptDispatch(key: string, script: StubDispatchScript): void {
    this.dispatchScripts.set(key, script);
  }

  scriptStatus(key: string, script: StubStatusScript): void {
    this.statusScripts.set(key, script);
    this.statusCallCounts.set(key, 0);
  }

  scriptCancel(key: string, script: StubCancelScript): void {
    this.cancelScripts.set(key, script);
  }

  async dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult> {
    this.dispatchedKeys.add(input.providerIdempotencyKey);
    const script = this.dispatchScripts.get(input.providerIdempotencyKey);
    if (script) return typeof script === "function" ? script() : script;
    return { outcome: "dispatched", providerDispatchId: `stub-dispatch-${input.providerIdempotencyKey}` };
  }

  async getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult> {
    const script = this.statusScripts.get(input.providerIdempotencyKey);
    if (!script) return { status: "completed", endedReason: "stub_default_completed" };
    if (typeof script === "function") return script();
    const count = this.statusCallCounts.get(input.providerIdempotencyKey) ?? 0;
    const result = script[Math.min(count, script.length - 1)]!;
    this.statusCallCounts.set(input.providerIdempotencyKey, count + 1);
    return result;
  }

  async cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult> {
    this.cancelCalls.push(input);
    const script = this.cancelScripts.get(input.providerIdempotencyKey);
    if (script) return typeof script === "function" ? script() : script;
    return { outcome: "cancelled" };
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd backend
npx vitest run tests/unit/stub-call-transport-provider.spec.ts
```

Expected: PASS (5 tests).

- [ ] **Step 5: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 6: Commit**

```bash
git add backend/src/modules/calls/adapters/stub-call-transport-provider.ts backend/tests/unit/stub-call-transport-provider.spec.ts
git commit -m "feat(dispatcher): add deterministic StubCallTransportProvider"
```

---

## Task 5: Pure orchestrator decision helpers

**Files:**
- Create: `backend/src/modules/calls/call-dispatch-orchestrator-decisions.ts`
- Test: `backend/tests/unit/call-dispatch-orchestrator-decisions.spec.ts`

**Interfaces:**
- Consumes: `TransportIdempotencyCapability` from Task 3.
- Produces: `shouldBlockRedispatch`, `requiresStatusPrecheckBeforeRedispatch`, `evaluateNotFoundDefinitiveThreshold` — consumed by Task 7 (orchestrator).

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/unit/call-dispatch-orchestrator-decisions.spec.ts
import { describe, expect, it } from "vitest";
import {
  evaluateNotFoundDefinitiveThreshold,
  requiresStatusPrecheckBeforeRedispatch,
  shouldBlockRedispatch,
} from "../../src/modules/calls/call-dispatch-orchestrator-decisions.js";

describe("shouldBlockRedispatch", () => {
  it("blocks only when unsupported, attempted, and the preceding attempt expired unresolved", () => {
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: true, state: "expired" })).toBe(true);
    expect(shouldBlockRedispatch("guaranteed", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("best_effort", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: false, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: true, state: "dead_letter" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", null)).toBe(false);
  });
});

describe("requiresStatusPrecheckBeforeRedispatch", () => {
  it("requires a precheck only for best_effort under the same unresolved-prior-attempt condition", () => {
    expect(requiresStatusPrecheckBeforeRedispatch("best_effort", { transportDispatchAttempted: true, state: "expired" })).toBe(true);
    expect(requiresStatusPrecheckBeforeRedispatch("guaranteed", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(requiresStatusPrecheckBeforeRedispatch("unsupported", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(requiresStatusPrecheckBeforeRedispatch("best_effort", null)).toBe(false);
  });
});

describe("evaluateNotFoundDefinitiveThreshold", () => {
  it("only fails once the consecutive count reaches the threshold", () => {
    expect(evaluateNotFoundDefinitiveThreshold(1, 3)).toBe("continue");
    expect(evaluateNotFoundDefinitiveThreshold(2, 3)).toBe("continue");
    expect(evaluateNotFoundDefinitiveThreshold(3, 3)).toBe("fail");
    expect(evaluateNotFoundDefinitiveThreshold(4, 3)).toBe("fail");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd backend
npx vitest run tests/unit/call-dispatch-orchestrator-decisions.spec.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// backend/src/modules/calls/call-dispatch-orchestrator-decisions.ts
import type { TransportIdempotencyCapability } from "./call-transport-provider.js";

export type PrecedingAttemptTransportState = { transportDispatchAttempted: boolean; state: string } | null;

function isUnresolvedPriorAttempt(preceding: PrecedingAttemptTransportState): boolean {
  return preceding !== null && preceding.transportDispatchAttempted && preceding.state === "expired";
}

export function shouldBlockRedispatch(capability: TransportIdempotencyCapability, preceding: PrecedingAttemptTransportState): boolean {
  return isUnresolvedPriorAttempt(preceding) && capability === "unsupported";
}

export function requiresStatusPrecheckBeforeRedispatch(capability: TransportIdempotencyCapability, preceding: PrecedingAttemptTransportState): boolean {
  return isUnresolvedPriorAttempt(preceding) && capability === "best_effort";
}

export type NotFoundThresholdDecision = "continue" | "fail";

export function evaluateNotFoundDefinitiveThreshold(consecutiveCount: number, threshold: number): NotFoundThresholdDecision {
  return consecutiveCount >= threshold ? "fail" : "continue";
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd backend
npx vitest run tests/unit/call-dispatch-orchestrator-decisions.spec.ts
```

Expected: PASS (3 tests).

- [ ] **Step 5: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 6: Commit**

```bash
git add backend/src/modules/calls/call-dispatch-orchestrator-decisions.ts backend/tests/unit/call-dispatch-orchestrator-decisions.spec.ts
git commit -m "feat(dispatcher): add pure orchestrator redispatch/threshold decisions"
```

---

## Task 6: Orchestrator env config

**Files:**
- Modify: `backend/src/config/env.ts`

**Interfaces:**
- Produces: `AppEnv.DISPATCH_ORCHESTRATOR_ENABLED: boolean`, `DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS: number`, `DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK: number`, `DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT: number`, `DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK: number`, `DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS: number`, `DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD: number`, `DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS: number` — consumed by Task 7.

- [ ] **Step 1: Add the fields to `EnvSchema`**

In `backend/src/config/env.ts`, inside `EnvSchema` (before the closing `})` and `.superRefine`), add:

```ts
  DISPATCH_ORCHESTRATOR_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK: z.coerce.number().int().min(1).max(200).default(10),
  DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT: z.coerce.number().int().min(1).max(10_000).default(200),
  DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK: z.coerce.number().int().min(1).max(500).default(20),
  DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD: z.coerce.number().int().min(1).max(100).default(3),
  DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(300_000),
```

- [ ] **Step 2: Verify existing env tests and typecheck still pass**

```bash
cd backend
npm run typecheck
npx vitest run tests/unit --grep env
```

Expected: PASS. (If no dedicated env unit test file exists, this step confirms via typecheck and the fact that `env()` is exercised by every integration test's app boot — run the full unit suite as a safety net: `npx vitest run tests/unit`.)

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/src/config/env.ts
git commit -m "feat(config): add dispatch orchestrator configuration"
```

---

## Task 7: `CallDispatchOrchestratorService` — full implementation

**Files:**
- Create: `backend/src/modules/calls/call-dispatch-orchestrator.service.ts`
- Test: `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts` (happy-path test only in this task; the rest of the scenario matrix is Tasks 9-13)

**Interfaces:**
- Consumes: `CallDispatcherService` (existing), `CallTransportProvider` (Task 3), `StubCallTransportProvider` (Task 4), decision helpers (Task 5), `env()` config (Task 6).
- Produces: `CallDispatchOrchestratorService` with `runOnce(workerId: string): Promise<void>`, `start(workerId: string): void`, `stop(): void`, and `OrchestratorConfig` / `defaultOrchestratorConfig()` — consumed by Task 8 (module wiring) and Tasks 9-13 (tests).

- [ ] **Step 1: Write the failing happy-path test**

```ts
// backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
import { afterEach, describe, expect, it } from "vitest";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";
import { CallDispatchOrchestratorService } from "../../src/modules/calls/call-dispatch-orchestrator.service.js";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2B dispatch orchestrator", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("drives a claimed Call from dispatch through completion in one runOnce pass, once the provider confirms completion", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-happy-path");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await orchestrator.runOnce("orchestrator.happy-1");
    let state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dispatched");
    expect(state.attempts[0].transport_dispatch_attempted_at).not.toBeNull();
    expect(state.attempts[0].provider_dispatch_id).toBe(`stub-dispatch-${state.job.provider_idempotency_key}`);

    transport.scriptStatus(state.job.provider_idempotency_key, [{ status: "completed", endedReason: "stub_call_ended" }]);
    await orchestrator.runOnce("orchestrator.happy-1");
    state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("completed");
    expect(state.call.status).toBe("ended");
    expect(state.call.ended_reason).toBe("stub_call_ended");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement `CallDispatchOrchestratorService`**

```ts
// backend/src/modules/calls/call-dispatch-orchestrator.service.ts
import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { env } from "../../config/env.js";
import {
  evaluateNotFoundDefinitiveThreshold,
  requiresStatusPrecheckBeforeRedispatch,
  shouldBlockRedispatch,
} from "./call-dispatch-orchestrator-decisions.js";
import { StubCallTransportProvider } from "./adapters/stub-call-transport-provider.js";
import type { CallTransportProvider, TransportStatusResult } from "./call-transport-provider.js";
import type { CallDispatcherService, DispatchClaim } from "./call-dispatcher.service.js";

type InFlightEntry = {
  attemptId: string;
  jobId: string;
  orgId: string;
  callId: string;
  leaseToken: string;
  providerIdempotencyKey: string;
  confirmed: boolean;
  providerDispatchId: string | null;
  consecutiveNotFoundDefinitive: number;
  unconfirmedSinceMs: number;
};

export type OrchestratorConfig = {
  pollIntervalMs: number;
  maxClaimsPerTick: number;
  maxLocalInFlight: number;
  maxConcurrentPerTick: number;
  heartbeatExtensionMs: number;
  notFoundDefinitiveThreshold: number;
  maxUnconfirmedDwellMs: number;
};

export function defaultOrchestratorConfig(): OrchestratorConfig {
  const config = env();
  return {
    pollIntervalMs: config.DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS,
    maxClaimsPerTick: config.DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK,
    maxLocalInFlight: config.DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT,
    maxConcurrentPerTick: config.DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK,
    heartbeatExtensionMs: config.DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS,
    notFoundDefinitiveThreshold: config.DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD,
    maxUnconfirmedDwellMs: config.DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS,
  };
}

@Injectable()
export class CallDispatchOrchestratorService implements OnModuleDestroy {
  private readonly logger = new Logger(CallDispatchOrchestratorService.name);
  private readonly inFlight = new Map<string, InFlightEntry>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly dispatcher: CallDispatcherService,
    private readonly transport: CallTransportProvider,
    private readonly config: OrchestratorConfig = defaultOrchestratorConfig(),
  ) {}

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    // Fail closed: the stub must never silently drive real customer calls in production. This
    // check only fires when execution is actually about to begin, so a control-plane-only
    // deployment (this method never called) still boots fine without a real provider.
    if (env().NODE_ENV === "production" && this.transport instanceof StubCallTransportProvider) {
      throw new Error("Refusing to start the dispatch orchestrator against the stub CallTransportProvider in production.");
    }
    this.stopped = false;
    this.scheduleNext(workerId, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    // Self-scheduling, not setInterval: the next tick is only scheduled after the current one
    // fully settles, so a slow tick can never overlap the next one on this instance.
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .catch((error) => this.logger.error({ event: "orchestrator_tick_failed", component: "call_dispatch_orchestrator", message: String(error) }))
        .finally(() => this.scheduleNext(workerId, this.config.pollIntervalMs));
    }, delayMs);
  }

  async runOnce(workerId: string): Promise<void> {
    await this.dispatcher.recoverExpired({});
    await this.processInFlight();
    await this.claimAndDispatch(workerId);
  }

  private async processInFlight(): Promise<void> {
    const entries = [...this.inFlight.values()];
    for (let index = 0; index < entries.length; index += this.config.maxConcurrentPerTick) {
      const batch = entries.slice(index, index + this.config.maxConcurrentPerTick);
      await Promise.allSettled(batch.map((entry) => this.processEntry(entry)));
    }
  }

  private async processEntry(entry: InFlightEntry): Promise<void> {
    try {
      await this.dispatcher.heartbeat(entry.orgId, entry.jobId, entry.leaseToken, this.config.heartbeatExtensionMs);
    } catch {
      // Stale/expired/lost ownership: drop local tracking silently. Never infer cancellation
      // intent from this rejection alone -- a different legitimate owner may now be managing
      // the same external execution, and calling transport.cancel() here could kill a call it
      // correctly dispatched. See the design spec's "Cancellation" section.
      this.inFlight.delete(entry.attemptId);
      return;
    }

    const status = await this.transport.getStatus({
      providerIdempotencyKey: entry.providerIdempotencyKey,
      providerDispatchId: entry.providerDispatchId,
    });

    if (entry.confirmed) {
      await this.resolveConfirmed(entry, status);
    } else {
      await this.resolveUnconfirmed(entry, status);
    }
  }

  private async resolveUnconfirmed(entry: InFlightEntry, status: TransportStatusResult): Promise<void> {
    try {
      if (status.status === "completed") {
        await this.dispatcher.acknowledgeDispatched(entry.orgId, entry.jobId, entry.leaseToken, entry.providerDispatchId ?? undefined);
        await this.dispatcher.reportCompletion(entry.orgId, entry.jobId, entry.leaseToken, { endedReason: status.endedReason });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "in_progress") {
        await this.dispatcher.acknowledgeDispatched(entry.orgId, entry.jobId, entry.leaseToken, entry.providerDispatchId ?? undefined);
        entry.confirmed = true;
        entry.consecutiveNotFoundDefinitive = 0;
        return;
      }
      if (status.status === "failed") {
        await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
          code: status.code, message: status.message, retryable: status.retryable,
        });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "not_found_definitive") {
        entry.consecutiveNotFoundDefinitive += 1;
        if (evaluateNotFoundDefinitiveThreshold(entry.consecutiveNotFoundDefinitive, this.config.notFoundDefinitiveThreshold) === "fail") {
          await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
            code: "transport_status_unresolved",
            message: "Transport definitively has no record of this dispatch attempt.",
            retryable: true,
          });
          this.inFlight.delete(entry.attemptId);
        }
        return;
      }
      // "unknown": never a definitive signal in this slice. Keep waiting; the heartbeat already
      // ran above, so the lease stays alive.
      entry.consecutiveNotFoundDefinitive = 0;
      if (Date.now() - entry.unconfirmedSinceMs > this.config.maxUnconfirmedDwellMs) {
        this.logger.warn({ event: "transport_dispatch_unconfirmed_stale", component: "call_dispatch_orchestrator" });
      }
    } catch {
      // A dispatcher-side rejection here means this attempt was already resolved elsewhere
      // (e.g. cancelled) between the heartbeat above and this mutation. Stop tracking it.
      this.inFlight.delete(entry.attemptId);
    }
  }

  private async resolveConfirmed(entry: InFlightEntry, status: TransportStatusResult): Promise<void> {
    try {
      if (status.status === "completed") {
        await this.dispatcher.reportCompletion(entry.orgId, entry.jobId, entry.leaseToken, { endedReason: status.endedReason });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "failed") {
        await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
          code: status.code, message: status.message, retryable: status.retryable,
        });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "not_found_definitive") {
        entry.consecutiveNotFoundDefinitive += 1;
        if (evaluateNotFoundDefinitiveThreshold(entry.consecutiveNotFoundDefinitive, this.config.notFoundDefinitiveThreshold) === "fail") {
          await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
            code: "transport_status_lost_after_dispatch",
            message: "Transport definitively lost a previously confirmed dispatch.",
            retryable: false,
          });
          this.inFlight.delete(entry.attemptId);
        }
        return;
      }
      entry.consecutiveNotFoundDefinitive = 0;
    } catch {
      this.inFlight.delete(entry.attemptId);
    }
  }

  private async claimAndDispatch(workerId: string): Promise<void> {
    const headroom = this.config.maxLocalInFlight - this.inFlight.size;
    if (headroom <= 0) return;
    const limit = Math.min(this.config.maxClaimsPerTick, headroom);
    for (let i = 0; i < limit; i += 1) {
      const claim = await this.dispatcher.claimNext(workerId, { candidateOrganizations: 32 });
      if (!claim) return;
      await this.dispatchClaim(claim);
    }
  }

  private async dispatchClaim(claim: DispatchClaim): Promise<void> {
    const preceding = await this.dispatcher.getPrecedingAttemptTransportState(claim.orgId, claim.jobId, claim.attempt);
    const capability = this.transport.capabilities.idempotentDispatch;

    if (shouldBlockRedispatch(capability, preceding)) {
      await this.dispatcher.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "transport_reconciliation_required",
        message: "A prior dispatch attempt for this call had an unresolved external side effect and this provider does not guarantee safe redispatch.",
        retryable: false,
      });
      return;
    }

    if (requiresStatusPrecheckBeforeRedispatch(capability, preceding)) {
      const precheck = await this.transport.getStatus({ providerIdempotencyKey: claim.providerIdempotencyKey, providerDispatchId: null });
      if (precheck.status === "in_progress" || precheck.status === "completed") {
        this.trackUnconfirmed(claim);
        return;
      }
    }

    await this.dispatcher.recordTransportDispatchIntent(claim.orgId, claim.jobId, claim.leaseToken);
    const result = await this.transport.dispatch({
      attemptId: claim.attemptId,
      callId: claim.callId,
      orgId: claim.orgId,
      providerIdempotencyKey: claim.providerIdempotencyKey,
      runtime: claim.runtime,
    });

    if (result.outcome === "dispatched") {
      await this.dispatcher.acknowledgeDispatched(claim.orgId, claim.jobId, claim.leaseToken, result.providerDispatchId);
      this.inFlight.set(claim.attemptId, {
        attemptId: claim.attemptId, jobId: claim.jobId, orgId: claim.orgId, callId: claim.callId,
        leaseToken: claim.leaseToken, providerIdempotencyKey: claim.providerIdempotencyKey,
        confirmed: true, providerDispatchId: result.providerDispatchId,
        consecutiveNotFoundDefinitive: 0, unconfirmedSinceMs: Date.now(),
      });
      return;
    }
    if (result.outcome === "failed") {
      await this.dispatcher.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: result.code, message: result.message, retryable: result.retryable,
      });
      return;
    }
    this.trackUnconfirmed(claim);
  }

  private trackUnconfirmed(claim: DispatchClaim): void {
    this.inFlight.set(claim.attemptId, {
      attemptId: claim.attemptId, jobId: claim.jobId, orgId: claim.orgId, callId: claim.callId,
      leaseToken: claim.leaseToken, providerIdempotencyKey: claim.providerIdempotencyKey,
      confirmed: false, providerDispatchId: null,
      consecutiveNotFoundDefinitive: 0, unconfirmedSinceMs: Date.now(),
    });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: PASS (1 test).

- [ ] **Step 5: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 6: Commit**

```bash
git add backend/src/modules/calls/call-dispatch-orchestrator.service.ts backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
git commit -m "feat(dispatcher): add CallDispatchOrchestratorService"
```

---

## Task 8: Module wiring and boot integration

**Files:**
- Modify: `backend/src/modules/calls/call.module.ts`
- Modify: `backend/src/main.ts`

**Interfaces:**
- Consumes: `CALL_TRANSPORT_PROVIDER` (Task 3), `StubCallTransportProvider` (Task 4), `CallDispatchOrchestratorService` (Task 7), `env().DISPATCH_ORCHESTRATOR_ENABLED` (Task 6).
- Produces: `app.get(CallDispatchOrchestratorService)` resolvable from the Nest DI container; orchestrator auto-starts at boot only when explicitly enabled.

- [ ] **Step 1: Update `call.module.ts`**

```ts
// backend/src/modules/calls/call.module.ts
import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { StubCallTransportProvider } from "./adapters/stub-call-transport-provider.js";
import { DashboardCallFilterOptionHydrationController } from "./call-filter-option-hydration.controller.js";
import { CallFilterOptionHydrationService } from "./call-filter-option-hydration.service.js";
import { DashboardCallController, DashboardCallLogsController, PublicCallController } from "./call.controller.js";
import { CallDispatchOrchestratorService } from "./call-dispatch-orchestrator.service.js";
import { CallDispatcherService } from "./call-dispatcher.service.js";
import { CALL_TRANSPORT_PROVIDER, type CallTransportProvider } from "./call-transport-provider.js";
import { CallQueryService } from "./call-query.service.js";
import { CallService } from "./call.service.js";

@Module({
  imports: [AssistantModule, AuthModule, ApiKeyModule],
  controllers: [
    PublicCallController,
    DashboardCallController,
    DashboardCallLogsController,
    DashboardCallFilterOptionHydrationController,
  ],
  providers: [
    CallService,
    CallQueryService,
    CallDispatcherService,
    CallFilterOptionHydrationService,
    { provide: CALL_TRANSPORT_PROVIDER, useFactory: () => new StubCallTransportProvider() },
    {
      provide: CallDispatchOrchestratorService,
      inject: [CallDispatcherService, CALL_TRANSPORT_PROVIDER],
      useFactory: (dispatcher: CallDispatcherService, transport: CallTransportProvider) =>
        new CallDispatchOrchestratorService(dispatcher, transport),
    },
  ],
  exports: [CallService, CallQueryService, CallDispatcherService, CallDispatchOrchestratorService, CALL_TRANSPORT_PROVIDER],
})
export class CallModule {}
```

- [ ] **Step 2: Wire boot-time start in `main.ts`**

In `backend/src/main.ts`, add the import:

```ts
import { CallDispatchOrchestratorService } from "./modules/calls/call-dispatch-orchestrator.service.js";
```

and, immediately after `await app.listen({ port: config.PORT, host: config.HOST });` and before the `Logger.log(...)` line, add:

```ts
  if (config.DISPATCH_ORCHESTRATOR_ENABLED) {
    const orchestrator = app.get(CallDispatchOrchestratorService);
    orchestrator.start(`orchestrator-${randomUUID()}`);
  }
```

(`randomUUID` is already imported at the top of `main.ts`.) `app.enableShutdownHooks()` is already called earlier in `bootstrap()`, so `CallDispatchOrchestratorService.onModuleDestroy()` (Task 7) will call `stop()` automatically on SIGTERM/SIGINT — no additional shutdown wiring needed.

- [ ] **Step 3: Verify the app still boots correctly in tests (orchestrator disabled by default)**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
npx vitest run tests/unit
```

Expected: all PASS (integration test harness apps boot via `createIntegrationApp()`, unaffected since `DISPATCH_ORCHESTRATOR_ENABLED` defaults to `false`).

- [ ] **Step 4: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/calls/call.module.ts backend/src/main.ts
git commit -m "feat(dispatcher): wire CallTransportProvider and orchestrator into CallModule"
```

---

## Task 9: Orchestrator integration tests — dispatch failures and ambiguous resolution

**Files:**
- Modify: `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts`

**Interfaces:**
- Consumes: everything from Tasks 1-8.

- [ ] **Step 1: Add failing tests**

Append to `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts`:

```ts
  it("dead-letters immediately on a non-retryable dispatch failure and retry-waits on a retryable one", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-dispatch-failure");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    transport.scriptDispatch(key, { outcome: "failed", retryable: false, code: "provider_rejected", message: "rejected" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await orchestrator.runOnce("orchestrator.dispatch-failure");
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dead_letter");
    expect(state.attempts[0].failure_code).toBe("provider_rejected");
  });

  it("resolves an ambiguous dispatch to completion, to failure, and to bounded not_found_definitive failure under a guaranteed-capability provider", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-ambiguous-guaranteed");

    // ambiguous -> completed
    const callA = await createWebCall(harness, tenant);
    const keyA = (await dispatcherState(harness, callA.id)).job.provider_idempotency_key;
    const transportA = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportA.scriptDispatch(keyA, { outcome: "ambiguous" });
    transportA.scriptStatus(keyA, [{ status: "completed", endedReason: "resolved_ambiguous" }]);
    const orchestratorA = new CallDispatchOrchestratorService(harness.dispatcher, transportA);
    await orchestratorA.runOnce("orchestrator.ambiguous-a-1");
    expect((await dispatcherState(harness, callA.id)).job.state).toBe("leased");
    await orchestratorA.runOnce("orchestrator.ambiguous-a-1");
    const stateA = await dispatcherState(harness, callA.id);
    expect(stateA.job.state).toBe("completed");
    expect(stateA.call.ended_reason).toBe("resolved_ambiguous");

    // ambiguous -> failed
    const callB = await createWebCall(harness, tenant);
    const keyB = (await dispatcherState(harness, callB.id)).job.provider_idempotency_key;
    const transportB = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportB.scriptDispatch(keyB, { outcome: "ambiguous" });
    transportB.scriptStatus(keyB, [{ status: "failed", retryable: true, code: "provider_lost", message: "lost" }]);
    const orchestratorB = new CallDispatchOrchestratorService(harness.dispatcher, transportB);
    await orchestratorB.runOnce("orchestrator.ambiguous-b-1");
    await orchestratorB.runOnce("orchestrator.ambiguous-b-1");
    expect((await dispatcherState(harness, callB.id)).job.state).toBe("retry_wait");

    // ambiguous -> bounded not_found_definitive -> failure
    const callC = await createWebCall(harness, tenant);
    const keyC = (await dispatcherState(harness, callC.id)).job.provider_idempotency_key;
    const transportC = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportC.scriptDispatch(keyC, { outcome: "ambiguous" });
    transportC.scriptStatus(keyC, [{ status: "not_found_definitive" }]);
    const orchestratorC = new CallDispatchOrchestratorService(harness.dispatcher, transportC, {
      pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 2, maxUnconfirmedDwellMs: 300_000,
    });
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1"); // dispatch -> ambiguous, track
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1"); // not_found_definitive, count=1, continue
    expect((await dispatcherState(harness, callC.id)).job.state).toBe("leased");
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1"); // not_found_definitive, count=2, fail
    const stateC = await dispatcherState(harness, callC.id);
    expect(stateC.job.state).toBe("retry_wait");
    expect(stateC.attempts[0].failure_code).toBe("transport_status_unresolved");
  });
```

- [ ] **Step 2: Run tests to verify they fail or pass appropriately**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: PASS immediately (the implementation from Task 7 already covers this logic) — this task is verification-only for these scenarios, not new implementation. If any assertion fails, fix the corresponding branch in `call-dispatch-orchestrator.service.ts` from Task 7 until all pass.

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
git commit -m "test(dispatcher): cover orchestrator dispatch-failure and ambiguous-resolution paths"
```

---

## Task 10: Capability-gated redispatch guard tests

**Files:**
- Modify: `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts`

- [ ] **Step 1: Add failing/verifying tests**

```ts
  it("blocks redispatch and requires reconciliation when idempotency is unsupported and a prior attempt's dispatch outcome was never resolved", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-unsupported-guard");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "unsupported" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, {
      pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
    });
    await orchestrator.runOnce("orchestrator.unsupported-1"); // claim + ambiguous dispatch, tracked unconfirmed

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    const { expireOwnershipLease, waitUntilDatabaseTime } = await import("../helpers/dispatcher-phase1b21.js");
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    await orchestrator.runOnce("orchestrator.unsupported-2"); // must NOT call dispatch() again
    const finalState = await dispatcherState(harness, call.id);
    expect(finalState.job.state).toBe("dead_letter");
    expect(finalState.attempts[1].failure_code).toBe("transport_reconciliation_required");
    expect(transport.dispatchedKeys.has(key)).toBe(true); // only the first attempt ever called dispatch()
  });

  it("allows a guaranteed-capability provider to redispatch safely after the same unresolved-ambiguous scenario", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-guaranteed-redispatch");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, {
      pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
    });
    await orchestrator.runOnce("orchestrator.guaranteed-1");

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    const { expireOwnershipLease, waitUntilDatabaseTime } = await import("../helpers/dispatcher-phase1b21.js");
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    await orchestrator.runOnce("orchestrator.guaranteed-2"); // safe to redispatch
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("leased");
    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[1].transport_dispatch_attempted_at).not.toBeNull();
  });

  it("issues a status precheck before a best_effort-capability provider redispatches", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-best-effort-precheck");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "best_effort" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, {
      pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
    });
    await orchestrator.runOnce("orchestrator.best-effort-1");

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    const { expireOwnershipLease, waitUntilDatabaseTime } = await import("../helpers/dispatcher-phase1b21.js");
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    // Precheck reports the original dispatch actually completed -- must reconcile, not redispatch.
    transport.scriptStatus(key, [{ status: "completed", endedReason: "found_via_precheck" }]);
    await orchestrator.runOnce("orchestrator.best-effort-2");
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("leased"); // second attempt tracked unconfirmed, not yet ack'd
    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[1].transport_dispatch_attempted_at).toBeNull(); // dispatch() was never called

    await orchestrator.runOnce("orchestrator.best-effort-2"); // next tick resolves via getStatus again
    const finalState = await dispatcherState(harness, call.id);
    expect(finalState.job.state).toBe("completed");
    expect(finalState.call.ended_reason).toBe("found_via_precheck");
  });
```

- [ ] **Step 2: Run and verify**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: PASS. If the `best_effort` precheck test fails because the tracked entry immediately resolves to `completed` before a second tick can observe the intermediate "tracked unconfirmed" state, adjust `dispatchClaim`'s precheck branch in Task 7's implementation so it only tracks (never resolves synchronously) — re-run until green; do not weaken the assertions.

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
git commit -m "test(dispatcher): cover capability-gated redispatch guard and precheck"
```

---

## Task 11: Concurrency, cancellation-safety, and bounded-capacity tests

**Files:**
- Modify: `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts`

- [ ] **Step 1: Add failing/verifying tests**

```ts
  it("lets two concurrent orchestrator instances race the same backlog without double-dispatch", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-concurrency");
    await setConcurrencyLimit(harness, tenant.orgId, 10);
    const calls = await Promise.all(Array.from({ length: 5 }, () => createWebCall(harness!, tenant)));
    const transport = new StubCallTransportProvider();
    const orchestratorA = new CallDispatchOrchestratorService(harness.dispatcher, transport);
    const orchestratorB = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await Promise.all([orchestratorA.runOnce("orchestrator.race-a"), orchestratorB.runOnce("orchestrator.race-b")]);

    for (const call of calls) {
      const state = await dispatcherState(harness, call.id);
      expect(state.attempts).toHaveLength(1);
      expect(state.job.state).toBe("dispatched");
    }
  });

  it("never calls transport.cancel() when an in-flight entry's heartbeat is rejected as stale", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-no-auto-cancel");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);
    await orchestrator.runOnce("orchestrator.no-cancel-1");
    const claimed = (await dispatcherState(harness, call.id)).attempts[0];

    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "user", actorId: "usr_test" });

    await orchestrator.runOnce("orchestrator.no-cancel-1"); // heartbeat on the now-released lease is rejected
    expect(transport.cancelCalls).toHaveLength(0);
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("cancelled");
    expect(claimed.id).toBe(state.attempts[0].id);
  });

  it("stops claiming once local in-flight capacity is reached, freeing headroom for other instances", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-bounded-capacity");
    await setConcurrencyLimit(harness, tenant.orgId, 10);
    await Promise.all(Array.from({ length: 5 }, () => createWebCall(harness!, tenant)));
    const transport = new StubCallTransportProvider();
    transport.scriptStatus("__never_completes__", [{ status: "in_progress" }]); // unused key, no effect
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, {
      pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 2, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
    });

    await orchestrator.runOnce("orchestrator.bounded-1");
    const dispatchedCount = (
      await Promise.all((await harness.sql<{ id: string }[]>`SELECT id FROM calls WHERE org_id = ${tenant.orgId}`)
        .map((row) => dispatcherState(harness!, row.id)))
    ).filter((state) => state.job.state === "dispatched").length;
    expect(dispatchedCount).toBe(2); // capped by maxLocalInFlight, not the 5 available or maxClaimsPerTick
  });
```

Add `setConcurrencyLimit` to the top-level import from `../helpers/dispatcher-phase1b21.js` in this file.

- [ ] **Step 2: Run and verify**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: PASS. If the concurrency test flakes on lock contention timing, that is itself meaningful signal — investigate via the design's existing dispatcher-concurrency test patterns (`call-dispatch-claim-concurrency.e2e.spec.ts`) rather than loosening the assertion.

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
git commit -m "test(dispatcher): cover orchestrator concurrency, no-auto-cancel, and bounded capacity"
```

---

## Task 12: Non-overlapping self-scheduling loop test

**Files:**
- Modify: `backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts`

- [ ] **Step 1: Add a failing/verifying test**

```ts
  it("never overlaps ticks even when a tick takes longer than the poll interval", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-non-overlapping");
    await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    let concurrentTicks = 0;
    let maxObservedConcurrency = 0;
    const dispatcher = harness.dispatcher;
    const originalRecoverExpired = dispatcher.recoverExpired.bind(dispatcher);
    dispatcher.recoverExpired = async (...args: Parameters<typeof originalRecoverExpired>) => {
      concurrentTicks += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, concurrentTicks);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await originalRecoverExpired(...args);
      concurrentTicks -= 1;
      return result;
    };
    const orchestrator = new CallDispatchOrchestratorService(dispatcher, transport, {
      pollIntervalMs: 10, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
      heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
    });

    orchestrator.start("orchestrator.non-overlapping");
    await new Promise((resolve) => setTimeout(resolve, 220));
    orchestrator.stop();

    expect(maxObservedConcurrency).toBe(1);
  });
```

- [ ] **Step 2: Run and verify**

```bash
cd backend
npx vitest run tests/integration/call-dispatch-orchestrator.e2e.spec.ts --no-file-parallelism
```

Expected: PASS.

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/tests/integration/call-dispatch-orchestrator.e2e.spec.ts
git commit -m "test(dispatcher): prove the orchestrator loop never overlaps ticks"
```

---

## Task 13: Production fail-closed / control-plane-only boot tests

**Files:**
- Create: `backend/tests/unit/call-dispatch-orchestrator-boot.spec.ts`

- [ ] **Step 1: Write the failing test**

```ts
// backend/tests/unit/call-dispatch-orchestrator-boot.spec.ts
import { afterEach, describe, expect, it, vi } from "vitest";

describe("CallDispatchOrchestratorService production fail-closed boot", () => {
  afterEach(() => {
    vi.doUnmock("../../src/config/env.js");
    vi.resetModules();
  });

  it("refuses to start against the stub adapter in production", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "production" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    const orchestrator = new CallDispatchOrchestratorService(
      {} as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    );
    expect(() => orchestrator.start("worker")).toThrow(/stub CallTransportProvider in production/);
    orchestrator.stop();
  });

  it("does not throw at construction time in production when execution is never started (control-plane-only boot)", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "production" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    expect(() => new CallDispatchOrchestratorService(
      {} as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    )).not.toThrow();
  });

  it("starts normally against the stub outside production", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "development" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    const orchestrator = new CallDispatchOrchestratorService(
      { recoverExpired: async () => ({ recovered: 0, deadLettered: 0 }), claimNext: async () => null } as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    );
    expect(() => orchestrator.start("worker")).not.toThrow();
    orchestrator.stop();
  });
});
```

- [ ] **Step 2: Run test to verify current behavior**

```bash
cd backend
npx vitest run tests/unit/call-dispatch-orchestrator-boot.spec.ts
```

Expected: PASS immediately — Task 7's `start()` implementation already contains this exact check. This task is verification-only; if any case fails, fix `start()` in `call-dispatch-orchestrator.service.ts` until all three pass.

- [ ] **Step 3: Lint, typecheck, build**

```bash
cd backend
npm run lint && npm run typecheck && npm run build
```

- [ ] **Step 4: Commit**

```bash
git add backend/tests/unit/call-dispatch-orchestrator-boot.spec.ts
git commit -m "test(dispatcher): cover orchestrator production fail-closed boot behavior"
```

---

## Task 14: Full verification gate and documentation

**Files:**
- Modify: `docs/IMPLEMENTATION_STATUS.md`
- Modify: `docs/PROJECT_PROGRESS.md`
- Modify: `docs/CHECKPOINT_LEDGER.md`

- [ ] **Step 1: Run the complete backend verification matrix**

```bash
cd backend
npm run lint
npm run typecheck
npm run build
npx vitest run tests/unit
npx vitest run tests/contract
npx vitest run tests/integration --no-file-parallelism
```

Expected: all PASS. Record the exact test counts observed (do not fabricate numbers — if PostgreSQL/Redis are unavailable in the execution environment, report the integration sweep as UNVERIFIED with the reason, per this project's established validation policy; do not report it as passing without having actually run it).

- [ ] **Step 2: Update `docs/IMPLEMENTATION_STATUS.md`**

Add a new bullet under "Implemented / materially implemented" describing the completed slice (provider-neutral `CallTransportProvider` contract, durable pre-dispatch intent marker, deterministic stub adapter, self-scheduling orchestrator with capability-aware ambiguous-dispatch resolution, bounded local in-flight capacity, and the explicitly deferred crash-re-adoption/cancel-forwarding/callback-ingress scope boundaries), and update the "Next depth-first sequence" list to remove the now-complete transport-abstraction item and reflect that a real LiveKit adapter (Phase 7, `CallTransportProvider` implementation) is the next dispatcher-adjacent milestone once the items ahead of it in sequence are reached.

- [ ] **Step 3: Update `docs/PROJECT_PROGRESS.md`**

Update "Current orchestration state" and "Immediate next action" to reflect this slice's completion, following the exact structure/tone of the existing Phase 1B.2.2A entry (test counts, what was verified, what remains UNVERIFIED and why, explicit statement of the deferred scope boundaries).

- [ ] **Step 4: Update `docs/CHECKPOINT_LEDGER.md`**

Add a new row for this slice ("1B.2.2B dispatcher transport abstraction (`CallTransportProvider` boundary + orchestrator)") following the exact table format and column conventions of the existing rows, with real validation evidence from Step 1.

- [ ] **Step 5: Commit**

```bash
git add docs/IMPLEMENTATION_STATUS.md docs/PROJECT_PROGRESS.md docs/CHECKPOINT_LEDGER.md
git commit -m "docs: record Phase 1B.2.2B CallTransportProvider boundary checkpoint"
```

- [ ] **Step 6: Push (only if the user has asked for this work to be pushed, per this session's established workflow)**

```bash
git push origin main
```
