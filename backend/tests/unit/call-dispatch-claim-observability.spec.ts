import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const source = await readFile(new URL("../../src/modules/calls/call-dispatcher.service.ts", import.meta.url), "utf8");

describe("Call dispatcher claim observability contract", () => {
  it("emits every Phase 1B.2.1 admission outcome through the existing structured logger", () => {
    for (const event of [
      "claim_success",
      "no_eligible_work",
      "organization_saturated",
      "fairness_candidate_skipped",
      "schedule_expired_before_admission",
      "runtime_resolution_failure_before_admission",
      "claim_transaction_rollback",
    ]) {
      expect(source).toContain(`this.observe(\"${event}\"`);
    }
    expect(source).toContain("new Logger(CallDispatcherService.name)");
    expect(source).toContain("this.logger.log({ event: `call_dispatch.${event}`, ...dimensions })");
  });

  it("keeps the dispatch layer provider-neutral and forbids secret/high-cardinality log dimensions", () => {
    const lower = source.toLowerCase();
    for (const provider of ["livekit", "twilio", "telnyx", "deepgram", "elevenlabs", "anthropic", "openai", "sip"] ) {
      expect(lower).not.toContain(`from \"${provider}`);
      expect(lower).not.toContain(`require(\"${provider}`);
    }
    expect(source).toContain("no orgId/callId/workerId/customer data");
    expect(source).toContain("credentials, provider config, or lease");
    expect(source).not.toContain("dimensions: { orgId");
    expect(source).not.toContain("dimensions: { callId");
    expect(source).not.toContain("dimensions: { workerId");
  });
});
