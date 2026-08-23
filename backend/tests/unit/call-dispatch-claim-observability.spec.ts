import { Logger } from "@nestjs/common";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantRuntimeResolver } from "../../src/modules/assistants/assistant-runtime-resolver.service.js";
import type { Database } from "../../src/common/db/database.js";
import { CallDispatcherService, type DispatchClaim } from "../../src/modules/calls/call-dispatcher.service.js";
import type { CallService } from "../../src/modules/calls/call.service.js";

const source = await readFile(new URL("../../src/modules/calls/call-dispatcher.service.ts", import.meta.url), "utf8");

function dispatcherForDb(db: object): CallDispatcherService {
  return new CallDispatcherService(
    { db } as unknown as Database,
    {} as AssistantRuntimeResolver,
    {} as CallService,
  );
}

const sampleClaim: DispatchClaim = {
  orgId: "org-secret-marker",
  callId: "call-secret-marker",
  jobId: "job-secret-marker",
  attemptId: "attempt-secret-marker",
  attempt: 1,
  leaseToken: "lease-token-secret-marker",
  leaseExpiresAt: "2026-08-23T03:00:00.000Z",
  providerIdempotencyKey: "provider-key-secret-marker",
  runtime: {
    assistantVersionId: "assistant-version-secret-marker",
    assistantVersion: "v1",
    toolVersions: [],
  },
};

const secretBearingClaim = Object.assign({}, sampleClaim, {
  customer: { number: "+14155550123" },
  credentials: "credential-secret-marker",
  providerSecretConfiguration: "provider-secret-configuration-marker",
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Call dispatcher claim observability contract", () => {
  it("emits every Phase 1B.2.1 admission outcome through the runtime logger without claim secrets or high-cardinality identity", async () => {
    const logSpy = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const now = new Date("2026-08-23T02:45:00.000Z");

    const outcomes = [
      {
        event: "claim_success",
        outcome: { kind: "claimed", claim: secretBearingClaim, callType: "webCall" },
      },
      {
        event: "organization_saturated",
        outcome: { kind: "saturated", active: 4, limit: 4 },
      },
      {
        event: "fairness_candidate_skipped",
        outcome: { kind: "fairness_skipped" },
      },
      {
        event: "schedule_expired_before_admission",
        outcome: { kind: "schedule_expired", callType: "outboundPhoneCall" },
      },
      {
        event: "runtime_resolution_failure_before_admission",
        outcome: { kind: "runtime_resolution_failed", callType: "webCall", failureCode: "ASSISTANT_NOT_PUBLISHED" },
      },
    ] as const;

    for (const { event, outcome } of outcomes) {
      const db = {
        execute: vi.fn().mockResolvedValue([{ org_id: "org-secret-marker" }]),
        transaction: vi.fn(),
      };
      const dispatcher = dispatcherForDb(db);
      Reflect.set(dispatcher, "tryClaimOrganization", vi.fn().mockResolvedValue(outcome));

      await dispatcher.claimNext("worker-secret-marker", { now, candidateOrganizations: 1 });
      expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({ event: `call_dispatch.${event}` }));
    }

    const noWorkDispatcher = dispatcherForDb({
      execute: vi.fn().mockResolvedValue([]),
      transaction: vi.fn(),
    });
    await expect(noWorkDispatcher.claimNext("worker-secret-marker", { now })).resolves.toBeNull();
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({ event: "call_dispatch.no_eligible_work" }));

    const rollbackError = Object.assign(new Error("credential-secret-marker provider-secret-configuration-marker"), { code: "40001" });
    const rollbackDispatcher = dispatcherForDb({
      execute: vi.fn().mockResolvedValue([{ org_id: "org-secret-marker" }]),
      transaction: vi.fn().mockRejectedValue(rollbackError),
    });
    await expect(rollbackDispatcher.claimNext("worker-secret-marker", { now, candidateOrganizations: 1 })).rejects.toThrow("credential-secret-marker");
    expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
      event: "call_dispatch.claim_transaction_rollback",
      failureCode: "40001",
    }));

    const serializedLogs = JSON.stringify(logSpy.mock.calls.map(([payload]) => payload));
    for (const forbiddenValue of [
      "org-secret-marker",
      "call-secret-marker",
      "job-secret-marker",
      "attempt-secret-marker",
      "worker-secret-marker",
      "lease-token-secret-marker",
      "provider-key-secret-marker",
      "assistant-version-secret-marker",
      "+14155550123",
      "credential-secret-marker",
      "provider-secret-configuration-marker",
    ]) {
      expect(serializedLogs).not.toContain(forbiddenValue);
    }
    for (const forbiddenKey of [
      "orgId",
      "callId",
      "jobId",
      "attemptId",
      "workerId",
      "leaseToken",
      "leaseTokenHash",
      "providerIdempotencyKey",
      "customer",
      "credentials",
      "providerSecretConfiguration",
    ]) {
      expect(serializedLogs).not.toContain(`"${forbiddenKey}"`);
    }
  });

  it("keeps a source-level guard for required events, provider neutrality, and low-cardinality logging", () => {
    for (const event of [
      "claim_success",
      "no_eligible_work",
      "organization_saturated",
      "fairness_candidate_skipped",
      "schedule_expired_before_admission",
      "runtime_resolution_failure_before_admission",
      "claim_transaction_rollback",
    ]) {
      expect(source).toMatch(new RegExp(`this\\.observe\\(["']${event}["']`));
    }

    expect(source).toContain("new Logger(CallDispatcherService.name)");
    expect(source).toMatch(/this\.logger\.log\(\{\s*event:\s*`call_dispatch\.\$\{event\}`,\s*\.\.\.dimensions\s*\}\)/);

    for (const provider of ["livekit", "twilio", "telnyx", "deepgram", "elevenlabs", "anthropic", "openai", "sip"]) {
      expect(source).not.toMatch(new RegExp(`(?:from\\s+["']${provider}|require\\(\\s*["']${provider})`, "i"));
    }

    expect(source).toContain("no orgId/callId/workerId/customer data");
    expect(source).toContain("credentials, provider config, or lease");
  });
});
