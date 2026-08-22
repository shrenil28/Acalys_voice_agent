import { describe, expect, it } from "vitest";
import {
  CreateCallSchema,
  DashboardCallFilterOptionsQuerySchema,
  DashboardCallListQuerySchema,
  PublicCallListQuerySchema,
} from "../../src/modules/calls/call.schemas.js";
import { normalizeDashboardFingerprint } from "../../src/modules/calls/call-query.service.js";

const web = { transport: { type: "web" as const }, assistantId: "asst_1" };

describe("Create Call request contract", () => {
  it("accepts saved Assistant and saved Squad web targets", () => {
    expect(CreateCallSchema.safeParse({ ...web, assistantVersion: "v3" }).success).toBe(true);
    expect(CreateCallSchema.safeParse({ transport: { type: "web" }, squadId: "sqd_1" }).success).toBe(true);
  });

  it("requires exactly one call target", () => {
    expect(CreateCallSchema.safeParse({ transport: { type: "web" } }).success).toBe(false);
    expect(CreateCallSchema.safeParse({ ...web, squadId: "sqd_1" }).success).toBe(false);
  });

  it("forbids assistantVersion with transient Assistant/Squad and saved Squad targets", () => {
    expect(CreateCallSchema.safeParse({ transport: { type: "web" }, assistant: { name: "Transient" }, assistantVersion: "v2" }).success).toBe(false);
    expect(CreateCallSchema.safeParse({ transport: { type: "web" }, squadId: "sqd_1", assistantVersion: "v2" }).success).toBe(false);
  });

  it("keeps phone and web shapes mutually exclusive", () => {
    expect(CreateCallSchema.safeParse({ ...web, phoneNumberId: "pn_1" }).success).toBe(false);
    expect(CreateCallSchema.safeParse({ assistantId: "asst_1", phoneNumberId: "pn_1", customer: { number: "+14155550123" } }).success).toBe(true);
  });

  it("supports Vapi customer email/externalId and opt-out from E164 checking", () => {
    expect(CreateCallSchema.safeParse({
      assistantId: "asst_1", phoneNumberId: "pn_1",
      customer: { number: "internalextension42", numberE164CheckEnabled: false, email: "person@example.com", externalId: "crm_123" },
    }).success).toBe(true);
    expect(CreateCallSchema.safeParse({ assistantId: "asst_1", phoneNumberId: "pn_1", customer: { number: "not-e164" } }).success).toBe(false);
    expect(CreateCallSchema.safeParse({ assistantId: "asst_1", phoneNumberId: "pn_1", customer: { number: "bad header", numberE164CheckEnabled: false } }).success).toBe(false);
  });

  it("accepts batch customers but never customer and customers together", () => {
    expect(CreateCallSchema.safeParse({
      assistantId: "asst_1", phoneNumberId: "pn_1",
      customers: [{ number: "+14155550123" }, { number: "+14155550124" }],
    }).success).toBe(true);
    expect(CreateCallSchema.safeParse({
      assistantId: "asst_1", phoneNumberId: "pn_1",
      customer: { number: "+14155550123" }, customers: [{ number: "+14155550124" }],
    }).success).toBe(false);
  });

  it("rejects inverted schedule windows", () => {
    expect(CreateCallSchema.safeParse({
      assistantId: "asst_1", phoneNumberId: "pn_1", customer: { number: "+14155550123" },
      schedulePlan: { earliestAt: "2030-01-02T00:00:00Z", latestAt: "2030-01-01T00:00:00Z" },
    }).success).toBe(false);
  });

  it("rejects secret-like Assistant override keys at any nesting depth", () => {
    const parsed = CreateCallSchema.safeParse({ ...web, assistantOverrides: { variableValues: { name: "Ada" }, nested: { apiKey: "secret" } } });
    expect(parsed.success).toBe(false);
  });

  it("rejects prototype-pollution keys inside generic runtime JSON", () => {
    const hostile = JSON.parse('{"variableValues":{"constructor":{"prototype":{"polluted":true}}}}');
    expect(CreateCallSchema.safeParse({ ...web, assistantOverrides: hostile }).success).toBe(false);
  });

  it("rejects oversized nested JSON before it becomes a durable Call override", () => {
    expect(CreateCallSchema.safeParse({ ...web, assistantOverrides: { data: "x".repeat(70 * 1024) } }).success).toBe(false);
  });
});

describe("Call list query contracts", () => {
  it("keeps the public Vapi-compatible list surface narrow", () => {
    const parsed = PublicCallListQuerySchema.parse({
      assistantId: "asst_1",
      limit: "1000",
      createdAtGt: "2026-08-01T00:00:00Z",
      createdAtGe: "2026-08-02T00:00:00Z",
      createdAtLt: "2026-09-01T00:00:00Z",
      createdAtLe: "2026-08-31T23:59:59Z",
      updatedAtGt: "2026-08-01T00:00:00Z",
      updatedAtGe: "2026-08-02T00:00:00Z",
      updatedAtLt: "2026-09-01T00:00:00Z",
      updatedAtLe: "2026-08-31T23:59:59Z",
    });
    expect(parsed.limit).toBe(1000);
    for (const dashboardOnly of ["status", "statuses", "types", "cursor", "sortBy", "durationMin", "costMax", "squadIds"]) {
      expect(PublicCallListQuerySchema.safeParse({ [dashboardOnly]: "x" }).success, dashboardOnly).toBe(false);
    }
    expect(PublicCallListQuerySchema.safeParse({ limit: 1001 }).success).toBe(false);
    expect(PublicCallListQuerySchema.parse({}).limit).toBe(100);
  });

  it("accepts rich dashboard filters and deterministically normalizes Squad IDs", () => {
    const parsed = DashboardCallListQuerySchema.parse({
      assistantIds: "asst_1,asst_2",
      squadIds: ["sqd_b,sqd_a", "sqd_b"],
      phoneNumberIds: ["pn_1", "pn_2"],
      statuses: "queued,ended",
      types: "webCall,inboundPhoneCall",
      endedReasons: "customer-ended-call,provider-failed",
      customerPhone: "+14155550123",
      durationMin: "3.5",
      durationMax: "120",
      costMin: "0.01",
      costMax: "5",
      sortBy: "duration",
      sortDir: "asc",
      limit: "50",
    });
    expect(parsed.assistantIds).toEqual(["asst_1", "asst_2"]);
    expect(parsed.squadIds).toEqual(["sqd_a", "sqd_b"]);
    expect(parsed.types).toEqual(["webCall", "inboundPhoneCall"]);
    expect(parsed.durationMin).toBe(3.5);
    expect(parsed.limit).toBe(50);

    const equivalent = DashboardCallListQuerySchema.parse({ ...parsed, squadIds: "sqd_b,sqd_a" });
    expect(normalizeDashboardFingerprint(parsed)).toBe(normalizeDashboardFingerprint(equivalent));
  });

  it("changes cursor identity when Squad filtering changes", () => {
    const plain = DashboardCallListQuerySchema.parse({ sortBy: "createdAt" });
    const filtered = DashboardCallListQuerySchema.parse({ sortBy: "createdAt", squadIds: "sqd_a" });
    expect(normalizeDashboardFingerprint(plain)).not.toBe(normalizeDashboardFingerprint(filtered));
  });

  it("rejects impossible dashboard ranges and malformed cursors", () => {
    expect(DashboardCallListQuerySchema.safeParse({ durationMin: 10, durationMax: 2 }).success).toBe(false);
    expect(DashboardCallListQuerySchema.safeParse({ costMin: 4, costMax: 2 }).success).toBe(false);
    expect(DashboardCallListQuerySchema.safeParse({ cursor: "x".repeat(5000) }).success).toBe(false);
    expect(DashboardCallListQuerySchema.safeParse({ squadIds: "," }).success).toBe(false);
  });

  it("bounds scalable filter option requests and accepts Squad history", () => {
    expect(DashboardCallFilterOptionsQuerySchema.parse({ kind: "assistant" }).limit).toBe(25);
    expect(DashboardCallFilterOptionsQuerySchema.safeParse({ kind: "squad" }).success).toBe(true);
    expect(DashboardCallFilterOptionsQuerySchema.safeParse({ kind: "assistant", limit: 101 }).success).toBe(false);
  });
});
