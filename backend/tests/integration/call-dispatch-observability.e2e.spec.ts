import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  expireOwnershipLease,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2A dispatcher observability", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
    vi.restoreAllMocks();
  });

  it("emits safe lifecycle events for claim, heartbeat, retry, dead-letter and recovery without ever logging a lease credential", async () => {
    const entries: unknown[][] = [];
    vi.spyOn(Logger.prototype, "log").mockImplementation((...args: unknown[]) => {
      entries.push(args);
    });

    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "observability");
    const tokens: string[] = [];

    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.observability-1", { leaseMs: 1_000, candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);
    tokens.push(claim!.leaseToken);

    const heartbeat = await harness.dispatcher.heartbeat(tenant.orgId, claim!.jobId, claim!.leaseToken, 1_000);
    expect(heartbeat.leaseExpiresAt).toBeTruthy();

    await expireOwnershipLease(harness, claim!.attemptId);
    await expect(
      harness.dispatcher.heartbeat(tenant.orgId, claim!.jobId, claim!.leaseToken, 30_000),
    ).rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });

    const recovered = await harness.dispatcher.recoverExpired({});
    expect(recovered).toEqual({ recovered: 1, deadLettered: 0 });

    const retryCall = await createWebCall(harness, tenant);
    const retryClaim = await harness.dispatcher.claimNext("worker.observability-2", { leaseMs: 30_000, candidateOrganizations: 1 });
    expect(retryClaim?.callId).toBe(retryCall.id);
    tokens.push(retryClaim!.leaseToken);
    const failed = await harness.dispatcher.reportFailure(
      tenant.orgId,
      retryClaim!.jobId,
      retryClaim!.leaseToken,
      { code: "provider_timeout", message: "observability failure", retryable: false },
    );
    expect(failed.state).toBe("dead_letter");

    const serialized = JSON.stringify(entries);
    for (const token of tokens) {
      expect(serialized).not.toContain(token);
    }

    const events = entries
      .flat()
      .filter((entry): entry is { event: string } => typeof entry === "object" && entry !== null && "event" in entry)
      .map((entry) => entry.event);
    expect(events).toEqual(expect.arrayContaining([
      "claim_success",
      "heartbeat_extended",
      "heartbeat_stale_rejected",
      "recovery_batch_completed",
      "attempt_dead_lettered",
      "capacity_reservation_active",
    ]));

    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.observability_cleanup" });
  });
});
