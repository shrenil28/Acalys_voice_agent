import { describe, expect, it, vi } from "vitest";
import {
  TelnyxNumberAdminAdapter,
  telnyxNumberMismatches,
  telnyxNumberRevision,
  telnyxDiversions,
  type TelnyxNumberRecord,
} from "../../src/modules/telephony/providers/telnyx/telnyx-number-admin.adapter.js";
import {
  CarrierNumberGoneError,
  CarrierPermissionError,
  CarrierUnavailableError,
} from "../../src/modules/telephony/carrier-number-admin.port.js";

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function record(overrides: Partial<TelnyxNumberRecord> = {}): TelnyxNumberRecord {
  const base = {
    id: "1293384261075731499",
    phoneNumber: "+14155550123",
    status: "active",
    connectionId: "app-1",
    translatedNumber: "",
    forwarding: { enabled: true, forwardsTo: "", type: "" },
    ...overrides,
  };
  return { ...base, diversions: telnyxDiversions(base), active: base.status === "active" };
}

/** A Telnyx account holding the listed numbers, answering list, voice and update requests. */
function account(numbers: Array<Record<string, unknown>>, voice: Record<string, unknown>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/voice")) return respond(200, { data: voice });
    if (init.method === "GET") return respond(200, { data: numbers });
    return respond(200, { data: {} });
  });
  return { adapter: new TelnyxNumberAdminAdapter("KEY_test_0123456789abcdef", { fetch }), calls };
}

describe("Telnyx number routing", () => {
  it("is ready only when routed to the owned application with nothing diverting it", () => {
    const desired = { connectionId: "app-1" };
    expect(telnyxNumberMismatches(desired, record())).toEqual([]);
    expect(telnyxNumberMismatches(desired, record({ connectionId: "previous-vendor" }))).toEqual(["connection_id"]);
    expect(telnyxNumberMismatches(desired, record({ forwarding: { enabled: true, forwardsTo: "+14155550000", type: "on-failure" } })))
      .toEqual(["call_forwarding"]);
    // A forward switched off, or with nowhere to go, diverts nothing.
    expect(telnyxNumberMismatches(desired, record({ forwarding: { enabled: false, forwardsTo: "+14155550000", type: "always" } })))
      .toEqual([]);
    expect(telnyxNumberMismatches(desired, record({ translatedNumber: "1000" }))).toEqual(["translated_number"]);
    expect(telnyxNumberMismatches(desired, record({ status: "port-pending" }))).toEqual(["number_status"]);
  });

  it("is released once detached, whatever else the owner configured", () => {
    expect(telnyxNumberMismatches({ connectionId: "" }, record({ connectionId: "", translatedNumber: "1000" }))).toEqual([]);
    expect(telnyxNumberMismatches({ connectionId: "" }, record())).toEqual(["connection_id"]);
    expect(telnyxNumberRevision({ connectionId: "app-1" })).not.toBe(telnyxNumberRevision({ connectionId: "app-2" }));
  });
});

describe("the Telnyx number adapter", () => {
  it("finds the exact number among partial matches and reads its routing", async () => {
    const { adapter, calls } = account([
      { id: "9", phone_number: "+141555501234", status: "active" },
      { id: "7", phone_number: "+14155550123", status: "active", connection_id: "stale" },
    ], {
      id: "7", phone_number: "+14155550123", connection_id: "app-1", translated_number: "",
      call_forwarding: { call_forwarding_enabled: true, forwards_to: "+14155559999", forwarding_type: "on-failure" },
    });
    await expect(adapter.observe("+14155550123")).resolves.toEqual({
      id: "7",
      phoneNumber: "+14155550123",
      status: "active",
      connectionId: "app-1",
      translatedNumber: "",
      forwarding: { enabled: true, forwardsTo: "+14155559999", type: "on-failure" },
      diversions: ["call_forwarding"],
      active: true,
    });
    expect(decodeURIComponent(calls[0]!.url)).toContain("filter[phone_number]=14155550123");
    expect(calls[1]!.url).toBe("https://api.telnyx.com/v2/phone_numbers/7/voice");
  });

  it("reports a number that is not on the account as absent", async () => {
    await expect(account([], {}).adapter.observe("+14155550123")).resolves.toBeNull();
  });

  it("routes the number, then clears what would divert it", async () => {
    const { adapter, calls } = account([], {});
    await adapter.apply(record({ connectionId: "previous", translatedNumber: "99", forwarding: { enabled: true, forwardsTo: "+1415", type: "always" } }), { connectionId: "app-1" });
    expect(calls.map(({ method, url, body }) => [method, url.replace("https://api.telnyx.com/v2", ""), body])).toEqual([
      ["PATCH", "/phone_numbers/1293384261075731499", { connection_id: "app-1" }],
      ["PATCH", "/phone_numbers/1293384261075731499/voice", { call_forwarding: { call_forwarding_enabled: false }, translated_number: "" }],
    ]);
  });

  it("only detaches when releasing, leaving the owner's own settings alone", async () => {
    const { adapter, calls } = account([], {});
    await adapter.apply(record({ translatedNumber: "99" }), { connectionId: "" });
    expect(calls.map(({ method, body }) => [method, body])).toEqual([["PATCH", { connection_id: "" }]]);
  });

  it("maps Telnyx failures to what they mean for the number", async () => {
    const failing = (status: number) => new TelnyxNumberAdminAdapter("KEY_test_0123456789abcdef", { fetch: async () => respond(status) });
    await expect(failing(401).observe("+14155550123")).rejects.toBeInstanceOf(CarrierPermissionError);
    await expect(failing(403).observe("+14155550123")).rejects.toBeInstanceOf(CarrierPermissionError);
    await expect(failing(404).apply(record(), { connectionId: "x" })).rejects.toBeInstanceOf(CarrierNumberGoneError);
    await expect(failing(429).observe("+14155550123")).rejects.toBeInstanceOf(CarrierUnavailableError);
    await expect(failing(502).observe("+14155550123")).rejects.toBeInstanceOf(CarrierUnavailableError);
    await expect(failing(422).apply(record(), { connectionId: "x" })).rejects.toBeInstanceOf(CarrierPermissionError);
  });
});
