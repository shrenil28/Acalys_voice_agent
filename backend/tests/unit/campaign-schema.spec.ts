import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_CONTACT_STATUSES,
  CAMPAIGN_ENDED_REASONS,
  CAMPAIGN_SERVER_MESSAGES,
  CAMPAIGN_STATUSES,
  CampaignContactsQuerySchema,
  CampaignListQuerySchema,
  CreateCampaignSchema,
  MAX_CAMPAIGN_CONTACTS,
  UpdateCampaignSchema,
} from "../../src/modules/campaigns/campaign.schemas.js";
import {
  assertCampaignTransition,
  cancellationEndedReason,
  canTransitionCampaign,
  canTransitionContact,
  isTerminalContactStatus,
} from "../../src/modules/campaigns/campaign-state-machine.js";

const customer = (number: string) => ({ number });
const base = { name: "Q4 outreach", assistantId: "asst_1", phoneNumberId: "pn_1" };
const issues = (input: unknown) => {
  const result = CreateCampaignSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

/**
 * These enums are public contract. A rename here is a breaking API change for every customer
 * client, so they are pinned by value rather than merely by type.
 */
describe("public enums", () => {
  it("pins the campaign statuses", () => {
    expect([...CAMPAIGN_STATUSES]).toEqual(["scheduled", "in-progress", "ended", "cancelled", "archived"]);
  });

  it("pins the ended reasons", () => {
    expect([...CAMPAIGN_ENDED_REASONS]).toEqual([
      "campaign.scheduled.ended-by-user",
      "campaign.in-progress.ended-by-user",
      "campaign.ended.success",
    ]);
  });

  it("pins the contact statuses IN LIFECYCLE ORDER", () => {
    // Declaration order is load-bearing: `sortBy=status` sorts by it, and the PostgreSQL enum
    // in migration 0078 is declared to match so the sort needs no CASE expression.
    expect([...CAMPAIGN_CONTACT_STATUSES]).toEqual([
      "contact.pending",
      "contact.dispatched",
      "contact.completed",
      "contact.failed",
      "contact.skipped",
      "contact.predial-failed",
    ]);
  });

  it("carries the complete serverMessages enum including the two nothing emits", () => {
    expect([...CAMPAIGN_SERVER_MESSAGES]).toEqual([
      "campaign.started", "campaign.cancelled", "campaign.ended", "campaign.archived",
      "campaign.unarchived", "contact.dispatched", "contact.completed", "contact.failed",
      "contact.skipped", "contact.predial-failed", "campaign.job.continued",
    ]);
  });

  it("keeps campaign.predial OUT of serverMessages", () => {
    // It is a blocking decision RPC, not a notification. Listing it would let a customer
    // "subscribe" to a synchronous gate.
    expect(CAMPAIGN_SERVER_MESSAGES).not.toContain("campaign.predial");
  });
});

describe("create validation", () => {
  it("accepts simple mode", () => {
    expect(CreateCampaignSchema.safeParse({ ...base, customers: [customer("+14155550100")] }).success).toBe(true);
  });

  it("accepts dial-plan mode", () => {
    expect(CreateCampaignSchema.safeParse({
      name: "Multi",
      assistantId: "asst_1",
      dialPlan: [
        { phoneNumberId: "pn_1", customers: [customer("+14155550100")] },
        { phoneNumberId: "pn_2", customers: [customer("+14155550101")] },
      ],
    }).success).toBe(true);
  });

  it("leaves maxConcurrency absent rather than defaulting it at the schema", () => {
    // A schema default would make "omitted" indistinguishable from "sent 10", and duplication
    // needs to tell those apart to inherit the source's value. The default is applied in the
    // service, after the duplication overlay.
    const parsed = CreateCampaignSchema.parse({ ...base, customers: [customer("+14155550100")] });
    expect(parsed.maxConcurrency).toBeUndefined();
  });

  it("still bounds maxConcurrency when it is supplied", () => {
    expect(CreateCampaignSchema.safeParse({ ...base, customers: [customer("+14155550100")], maxConcurrency: 0 }).success).toBe(false);
    expect(CreateCampaignSchema.safeParse({ ...base, customers: [customer("+14155550100")], maxConcurrency: 501 }).success).toBe(false);
    expect(CreateCampaignSchema.parse({ ...base, customers: [customer("+14155550100")], maxConcurrency: 5 }).maxConcurrency).toBe(5);
  });

  it("refuses two targets", () => {
    expect(issues({ ...base, squadId: "squad_1", customers: [customer("+14155550100")] }))
      .toContain("Exactly one of assistantId, workflowId, or squadId may be provided.");
  });

  it("refuses no target", () => {
    expect(issues({ name: "X", phoneNumberId: "pn_1", customers: [customer("+14155550100")] }))
      .toContain("Exactly one of assistantId, workflowId, or squadId is required.");
  });

  it("refuses phoneNumberId together with dialPlan", () => {
    expect(issues({
      ...base,
      dialPlan: [{ phoneNumberId: "pn_2", customers: [customer("+14155550100")] }],
    })).toContain("phoneNumberId and dialPlan are mutually exclusive.");
  });

  it("refuses a phone number with nobody to call", () => {
    expect(issues(base)).toContain("customers is required when phoneNumberId is provided.");
  });

  it("refuses callers with no number to call them from", () => {
    expect(issues({ name: "X", assistantId: "asst_1", customers: [customer("+14155550100")] }))
      .toContain("phoneNumberId is required when customers is provided.");
  });

  it("counts the audience ceiling ACROSS dial-plan entries", () => {
    // A hundred entries individually under the ceiling is how a million-call campaign would
    // otherwise get through.
    const entry = (id: string) => ({
      phoneNumberId: id,
      customers: Array.from({ length: 6_000 }, () => customer("+14155550100")),
    });
    expect(issues({ name: "X", assistantId: "asst_1", dialPlan: [entry("pn_1"), entry("pn_2")] })
      .some((message) => message.includes("at most 10000 contacts"))).toBe(true);
  });

  it("accepts exactly the audience ceiling", () => {
    const customers = Array.from({ length: MAX_CAMPAIGN_CONTACTS }, () => customer("+14155550100"));
    expect(CreateCampaignSchema.safeParse({ ...base, customers }).success).toBe(true);
  });

  it("refuses a customer with neither a number nor a SIP URI", () => {
    expect(issues({ ...base, customers: [{ name: "Nobody" }] }))
      .toContain("A customer requires either number or sipUri.");
  });

  it("refuses a non-E.164 number unless the check is disabled", () => {
    expect(issues({ ...base, customers: [customer("415-555-0100")] }))
      .toContain("number must be E.164 unless numberE164CheckEnabled is false.");
    expect(CreateCampaignSchema.safeParse({
      ...base,
      customers: [{ number: "sipuser1", numberE164CheckEnabled: false }],
    }).success).toBe(true);
  });

  it("refuses squadOverrides on an assistant campaign and vice versa", () => {
    expect(issues({ ...base, customers: [customer("+14155550100")], squadOverrides: { variableValues: {} } }))
      .toContain("squadOverrides applies to a squadId campaign. Use assistantOverrides with assistantId.");
  });

  it("refuses constructor and prototype override keys", () => {
    for (const key of ["constructor", "prototype"]) {
      const input = JSON.parse(
        `{"name":"X","assistantId":"asst_1","phoneNumberId":"pn_1","customers":[{"number":"+14155550100"}],`
        + `"assistantOverrides":{"variableValues":{"${key}":{"x":1}}}}`,
      );
      expect(issues(input).some((message) => message.includes("Prototype-mutating"))).toBe(true);
    }
  });

  it("neutralizes a __proto__ override key without polluting anything", () => {
    /**
     * `__proto__` behaves differently from its two siblings, and the difference is worth
     * pinning rather than discovering later.
     *
     * `z.record()` rebuilds the object by assignment, and assigning `__proto__` sets a
     * prototype instead of creating an own property -- so the key is GONE before
     * `assertSafeJsonObject` ever sees it, and the parse succeeds rather than failing.
     * `constructor` and `prototype` are ordinary own properties, survive the rebuild, and are
     * refused by name.
     *
     * The security outcome is the same either way: nothing is polluted, and no such key
     * reaches storage. `deepMergeOverrides` drops all three independently, so the guarantee
     * does not rest on this behaviour alone. The Call API shares it, because it shares the
     * schema primitives.
     */
    const input = JSON.parse(
      '{"name":"X","assistantId":"asst_1","phoneNumberId":"pn_1","customers":[{"number":"+14155550100"}],'
      + '"assistantOverrides":{"variableValues":{"__proto__":{"polluted":true}}}}',
    );
    const parsed = CreateCampaignSchema.parse(input);
    const values = parsed.assistantOverrides!.variableValues as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(values)).toEqual([]);
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses secret-bearing override keys", () => {
    expect(issues({
      ...base,
      customers: [customer("+14155550100")],
      assistantOverrides: { variableValues: { apiKey: "sk-live-x" } },
    }).some((message) => message.includes("Secret-bearing"))).toBe(true);
  });

  it("refuses a per-contact variable payload over the per-contact budget", () => {
    expect(issues({
      ...base,
      customers: [{ number: "+14155550100", assistantOverrides: { variableValues: { blob: "x".repeat(120_000) } } }],
    }).some((message) => message.includes("under 100000 characters"))).toBe(true);
  });

  it("refuses predialPlan without a server URL", () => {
    expect(issues({ ...base, customers: [customer("+14155550100")], predialPlan: { enabled: true } }))
      .toContain("predialPlan requires server.url. Without a destination there is nobody to ask.");
  });

  it("refuses serverMessages without a server URL", () => {
    expect(issues({ ...base, customers: [customer("+14155550100")], serverMessages: ["campaign.started"] }))
      .toContain("serverMessages requires server.url.");
  });

  it("accepts the two enum values nothing emits, because a selection may name them", () => {
    expect(CreateCampaignSchema.safeParse({
      ...base,
      customers: [customer("+14155550100")],
      server: { url: "https://hooks.example.com/campaign" },
      serverMessages: ["campaign.unarchived", "campaign.job.continued"],
    }).success).toBe(true);
  });

  it("refuses a duplicated serverMessage type", () => {
    expect(issues({
      ...base,
      customers: [customer("+14155550100")],
      server: { url: "https://hooks.example.com/campaign" },
      serverMessages: ["campaign.started", "campaign.started"],
    })).toContain("Duplicate server message type.");
  });

  it("refuses a latestAt before earliestAt", () => {
    expect(issues({
      ...base,
      customers: [customer("+14155550100")],
      schedulePlan: { earliestAt: "2026-10-02T10:00:00Z", latestAt: "2026-10-01T10:00:00Z" },
    })).toContain("latestAt must be greater than or equal to earliestAt.");
  });

  it("refuses an unknown field rather than ignoring it", () => {
    expect(CreateCampaignSchema.safeParse({ ...base, customers: [customer("+14155550100")], timezone: "UTC" }).success)
      .toBe(false);
  });

  it("lets a duplicate omit the target and audience it will inherit", () => {
    expect(CreateCampaignSchema.safeParse({ name: "Rerun", duplicateFromCampaignId: "camp_x" }).success).toBe(true);
  });
});

describe("update -- status-only cancellation", () => {
  it("accepts cancelled", () => {
    expect(UpdateCampaignSchema.parse({ status: "cancelled" }).status).toBe("cancelled");
  });

  it("accepts the documented V1 alias", () => {
    expect(UpdateCampaignSchema.parse({ status: "ended" }).status).toBe("ended");
  });

  it("REFUSES the configuration fields the generated SDK still advertises", () => {
    // Silently ignoring them would return 200 for an edit that never happened. Current V2
    // lifecycle documentation makes campaign configuration immutable, and this enforces it.
    for (const field of ["name", "assistantId", "squadId", "phoneNumberId", "dialPlan", "schedulePlan"]) {
      expect(UpdateCampaignSchema.safeParse({ status: "cancelled", [field]: "x" }).success).toBe(false);
    }
  });

  it("refuses any other status", () => {
    for (const status of ["scheduled", "in-progress", "archived"]) {
      expect(UpdateCampaignSchema.safeParse({ status }).success).toBe(false);
    }
  });
});

describe("read queries", () => {
  it("defaults includeCounters to false so a list pays no aggregate cost", () => {
    const parsed = CampaignListQuerySchema.parse({});
    expect(parsed.includeCounters).toBe(false);
    expect(parsed.limit).toBe(100);
    expect(parsed.page).toBe(1);
    expect(parsed.sortOrder).toBe("DESC");
    expect(parsed.sortBy).toBe("createdAt");
  });

  it("defaults contacts to position order with a page of fifty", () => {
    const parsed = CampaignContactsQuerySchema.parse({});
    expect(parsed.sortBy).toBe("position");
    expect(parsed.limit).toBe(50);
  });

  it("accepts one status or several", () => {
    expect(CampaignContactsQuerySchema.parse({ status: "contact.pending" }).status).toEqual(["contact.pending"]);
    expect(CampaignContactsQuerySchema.parse({ status: ["contact.pending", "contact.failed"] }).status)
      .toEqual(["contact.pending", "contact.failed"]);
  });

  it("caps the contacts page at a thousand", () => {
    expect(CampaignContactsQuerySchema.safeParse({ limit: 1001 }).success).toBe(false);
  });
});

describe("state machine", () => {
  it("runs the ordinary lifecycle", () => {
    expect(canTransitionCampaign("scheduled", "in-progress")).toBe(true);
    expect(canTransitionCampaign("in-progress", "ended")).toBe(true);
    expect(canTransitionCampaign("ended", "archived")).toBe(true);
  });

  it("never restarts a campaign", () => {
    expect(canTransitionCampaign("in-progress", "scheduled")).toBe(false);
    expect(canTransitionCampaign("ended", "in-progress")).toBe(false);
    expect(canTransitionCampaign("cancelled", "in-progress")).toBe(false);
  });

  it("makes archive final", () => {
    for (const status of ["scheduled", "in-progress", "ended", "cancelled"] as const) {
      expect(canTransitionCampaign("archived", status)).toBe(false);
    }
  });

  it("throws with a stable code", () => {
    expect(() => assertCampaignTransition("archived", "ended"))
      .toThrowError(/cannot move from archived to ended/);
  });

  it("derives the cancellation reason from the state being left", () => {
    expect(cancellationEndedReason("scheduled")).toBe("campaign.scheduled.ended-by-user");
    expect(cancellationEndedReason("in-progress")).toBe("campaign.in-progress.ended-by-user");
  });

  it("does NOT treat dispatched as terminal", () => {
    // A dispatched contact has a live Call that has not reported back. Counting it as terminal
    // would finalize campaigns while their calls were still ringing.
    expect(isTerminalContactStatus("contact.dispatched")).toBe(false);
    expect(isTerminalContactStatus("contact.pending")).toBe(false);
    for (const status of ["contact.completed", "contact.failed", "contact.skipped", "contact.predial-failed"] as const) {
      expect(isTerminalContactStatus(status)).toBe(true);
    }
  });

  it("lets a pending contact terminalize without ever having a Call", () => {
    expect(canTransitionContact("contact.pending", "contact.skipped")).toBe(true);
    expect(canTransitionContact("contact.pending", "contact.predial-failed")).toBe(true);
  });

  it("lets only a Call outcome move a dispatched contact", () => {
    expect(canTransitionContact("contact.dispatched", "contact.completed")).toBe(true);
    expect(canTransitionContact("contact.dispatched", "contact.failed")).toBe(true);
    expect(canTransitionContact("contact.dispatched", "contact.skipped")).toBe(false);
    expect(canTransitionContact("contact.dispatched", "contact.predial-failed")).toBe(false);
  });

  it("makes every terminal contact status final", () => {
    for (const from of ["contact.completed", "contact.failed", "contact.skipped", "contact.predial-failed"] as const) {
      for (const to of CAMPAIGN_CONTACT_STATUSES) {
        expect(canTransitionContact(from, to)).toBe(false);
      }
    }
  });
});
