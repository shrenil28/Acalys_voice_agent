import { describe, expect, it } from "vitest";
import { campaignBackoffDelayMs } from "../../src/modules/campaigns/campaign-server-message.publisher.js";
import { CampaignServerSchema } from "../../src/modules/campaigns/campaign-server.schemas.js";

const server = (backoffPlan: Record<string, unknown> | null) => CampaignServerSchema.parse({
  url: "https://hooks.example.com/campaign",
  timeoutSeconds: 20,
  credentialId: null,
  headers: [],
  networkPolicy: { staticEgressEnabled: false },
  encryptedPaths: [],
  backoffPlan,
});

describe("campaign server retry policy", () => {
  it("uses the public fixed/no-retry defaults", () => {
    const parsed = server({}).backoffPlan!;
    expect(parsed).toEqual({ type: "fixed", maxRetries: 0, baseDelaySeconds: 1, excludedStatusCodes: [] });
    expect(campaignBackoffDelayMs(parsed, 1)).toBe(1_000);
    expect(campaignBackoffDelayMs(parsed, 5)).toBe(1_000);
  });

  it("uses exponential retry number semantics with an internal safety cap", () => {
    const parsed = server({ type: "exponential", maxRetries: 10, baseDelaySeconds: 2 }).backoffPlan!;
    expect(campaignBackoffDelayMs(parsed, 1)).toBe(2_000);
    expect(campaignBackoffDelayMs(parsed, 2)).toBe(4_000);
    expect(campaignBackoffDelayMs(parsed, 10)).toBe(300_000);
  });

  it("accepts unique excluded HTTP statuses and refuses duplicates", () => {
    expect(server({ excludedStatusCodes: [400, 401, 403, 404] }).backoffPlan?.excludedStatusCodes)
      .toEqual([400, 401, 403, 404]);
    expect(() => server({ excludedStatusCodes: [400, 400] })).toThrow(/Duplicate status code/);
  });

  it("does not expose the internal delay ceiling as a public field", () => {
    expect(() => server({ maxDelaySeconds: 30 })).toThrow();
  });
});
