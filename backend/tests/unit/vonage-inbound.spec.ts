import { describe, expect, it, vi } from "vitest";
import { vonageToken } from "../helpers/vonage-jwt.js";
import {
  normalizeVonageLegStatus,
  verifyVonageSignedRequest,
  VonageWebhookAdapter,
  VONAGE_TOKEN_WINDOW_SECONDS,
} from "../../src/modules/telephony/providers/vonage/vonage-webhook.adapter.js";
import { VonageApplicationAdapter, vonageApplicationDrift } from "../../src/modules/telephony/providers/vonage/vonage-application.adapter.js";
import { VonageNumberAdminAdapter, vonageNumberRecord } from "../../src/modules/telephony/providers/vonage/vonage-number-admin.adapter.js";
import { vonageAnswerNcco } from "../../src/modules/calls/inbound/vonage-inbound.ncco.js";
import { carrierApplicationSpec } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { OutboundTrunkAmbiguityError, OutboundTrunkUnavailableError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { CarrierUnavailableError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import { telephonyProviderSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { trustedAddresses, trustedAdmission, carrierTrustKey } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";

const credentials = { apiKey: "a1b2c3d4", apiSecret: "Xy9kLmN2pQ4rS6tU", signatureSecret: "sig-secret-0123456789abcdef" };
const receivedAt = new Date("2026-09-29T10:00:00.000Z");
const iat = Math.floor(receivedAt.getTime() / 1000);

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Vonage signed callbacks", () => {
  const body = Buffer.from(JSON.stringify({ to: "918012345678", from: "919812345678", conversation_uuid: "CON-1" }));
  const verify = (token: string, rawBody: Buffer = body, at: Date = receivedAt) => verifyVonageSignedRequest({
    signatureSecret: credentials.signatureSecret, apiKey: credentials.apiKey, rawBody, authorization: `Bearer ${token}`, receivedAt: at,
  });
  const token = (extra: Partial<Parameters<typeof vonageToken>[0]> = {}) =>
    vonageToken({ secret: credentials.signatureSecret, apiKey: credentials.apiKey, body, iat, ...extra });

  it("accepts a token that covers exactly these bytes", () => {
    expect(verify(token())).toMatchObject({ iss: "Vonage", api_key: credentials.apiKey });
    // The hash may be written in either case.
    expect(verify(token({ mutate: (claims) => ({ ...claims, payload_hash: String(claims.payload_hash).toUpperCase() }) }))).not.toBeNull();
    expect(verifyVonageSignedRequest({
      signatureSecret: credentials.signatureSecret, apiKey: credentials.apiKey, rawBody: body,
      authorization: `bearer ${token()}`, receivedAt,
    })).not.toBeNull();
  });

  it("refuses each way a token can fail to prove this request", () => {
    expect(verify(token({ secret: "another-signature-secret-0123" }))).toBeNull();
    expect(verify(token({ apiKey: "ffffffff" }))).toBeNull();
    expect(verify(token(), Buffer.from(`${body.toString()} `))).toBeNull();
    expect(verify(token({ mutate: (claims) => ({ ...claims, iss: "vonage" }) }))).toBeNull();
    expect(verify(token({ mutate: ({ payload_hash: _hash, ...rest }) => rest }))).toBeNull();
    expect(verify(token({ mutate: (claims) => ({ ...claims, payload_hash: "abc" }) }))).toBeNull();
    expect(verify(token({ mutate: ({ iat: _iat, ...rest }) => rest }))).toBeNull();
    expect(verify(token({ mutate: (claims) => ({ ...claims, iat: String(claims.iat) }) }))).toBeNull();
    expect(verify(token({ mutate: (claims) => ({ ...claims, exp: iat - 1 }) }))).toBeNull();
    expect(verify(token({ mutate: (claims) => ({ ...claims, exp: "soon" }) }))).toBeNull();
    for (const alg of ["none", "HS384", "RS256", "hs256"]) expect(verify(token({ header: { alg } })), alg).toBeNull();
    expect(verify(token({ header: {} }))).toBeNull();
  });

  it("holds iat to a window either side of receipt", () => {
    expect(verify(token({ iat: iat - VONAGE_TOKEN_WINDOW_SECONDS }))).not.toBeNull();
    expect(verify(token({ iat: iat - VONAGE_TOKEN_WINDOW_SECONDS - 1 }))).toBeNull();
    expect(verify(token({ iat: iat + VONAGE_TOKEN_WINDOW_SECONDS }))).not.toBeNull();
    expect(verify(token({ iat: iat + VONAGE_TOKEN_WINDOW_SECONDS + 1 }))).toBeNull();
  });

  it("refuses a malformed Authorization header without throwing", () => {
    for (const authorization of [undefined, "", "Bearer", "Bearer a b", `Basic ${token()}`, "Bearer a.b", `Bearer ${"a".repeat(5000)}`, "Bearer a.b.c", "Bearer a..c", `Bearer ${token()}x`]) {
      expect(verifyVonageSignedRequest({
        signatureSecret: credentials.signatureSecret, apiKey: credentials.apiKey, rawBody: body, authorization, receivedAt,
      }), String(authorization).slice(0, 20)).toBeNull();
    }
  });

  it("normalises answer, event and connect-leg requests by route", () => {
    const adapter = new VonageWebhookAdapter(credentials);
    const request = (variant: string | undefined, fields: Record<string, unknown>) => {
      const rawBody = Buffer.from(JSON.stringify(fields));
      return adapter.authenticateAndNormalize({
        form: "signed_body", rawBody, receivedAt, ...(variant ? { variant } : {}),
        headers: { authorization: `Bearer ${vonageToken({ secret: credentials.signatureSecret, apiKey: credentials.apiKey, body: rawBody, iat })}` },
      });
    };
    const answer = request("answer", { to: "918012345678", from: "919812345678", uuid: "leg", conversation_uuid: "CON-9" });
    expect(answer).toMatchObject({
      kind: "authenticated",
      event: { kind: "inbound_call", provider: "vonage", accountIdentifier: "a1b2c3d4", providerCallId: "CON-9", to: "+918012345678", from: "+919812345678" },
    });
    // A hidden or non-numeric caller is an empty caller, never a guessed number.
    expect(request("answer", { to: "918012345678", from: "anonymous", conversation_uuid: "CON-9" }))
      .toMatchObject({ kind: "authenticated", event: { from: "" } });
    expect(request("answer", { to: "not-a-number", from: "919812345678", conversation_uuid: "CON-9" })).toEqual({ kind: "rejected" });
    expect(request("answer", { to: "918012345678", from: "919812345678" })).toEqual({ kind: "rejected" });
    expect(request("answer", { to: "918012345678", conversation_uuid: "bad id with spaces" })).toEqual({ kind: "rejected" });
    // No route, or one that is not Vonage's: not a request to read.
    expect(request(undefined, { to: "918012345678", conversation_uuid: "CON-9" })).toEqual({ kind: "rejected" });
    expect(request("hangup", { conversation_uuid: "CON-9", status: "completed" })).toEqual({ kind: "rejected" });

    expect(request("dial", { status: "answered", direction: "outbound", conversation_uuid: "CON-9" }))
      .toMatchObject({ kind: "authenticated", event: { kind: "voice_status", providerCallId: "CON-9", observation: { settlement: { kind: "answered" } } } });
    expect(request("dial", { status: "ringing", direction: "outbound", conversation_uuid: "CON-9" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(request("dial", { status: "answered", direction: "inbound", conversation_uuid: "CON-9" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(request("event", { status: "answered", direction: "inbound", conversation_uuid: "CON-9" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(request("event", { status: "completed", direction: "outbound", conversation_uuid: "CON-9" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(request("event", { status: "completed", direction: "inbound", conversation_uuid: "CON-9", duration: "12" })).toMatchObject({
      kind: "authenticated",
      event: { observation: { terminal: { connected: true, endedReason: "carrier_completed" } } },
      evidence: { facts: { kind: "voice_status", status: "completed", durationSeconds: 12 } },
    });
    expect(request("event", { status: "completed", direction: "inbound", conversation_uuid: "CON-9", duration: "0" })).toMatchObject({
      event: { observation: { terminal: { connected: false } } },
    });
    // Nested objects in the body are never read, and a redelivery is the same event.
    const first = request("dial", { status: "answered", conversation_uuid: "CON-9", custom_data: { conversation_uuid: "CON-evil" } });
    const second = request("dial", { status: "answered", conversation_uuid: "CON-9", custom_data: { conversation_uuid: "CON-evil" } });
    expect(first).toMatchObject({ event: { providerCallId: "CON-9" } });
    expect(first).toEqual(second);
    // Another form of request, or a body that is not an object, is refused.
    expect(adapter.authenticateAndNormalize({ form: "form", eventKind: "inbound_call", canonicalUrl: "https://x", signature: "", params: {} })).toEqual({ kind: "rejected" });
    expect(request("dial", [] as never)).toEqual({ kind: "rejected" });
  });

  it("carries a leg's price with the event that ends it, in euros, and never a price it cannot read", () => {
    const adapter = new VonageWebhookAdapter(credentials);
    const request = (variant: string, fields: Record<string, unknown>) => {
      const rawBody = Buffer.from(JSON.stringify(fields));
      return adapter.authenticateAndNormalize({
        form: "signed_body", rawBody, receivedAt, variant,
        headers: { authorization: `Bearer ${vonageToken({ secret: credentials.signatureSecret, apiKey: credentials.apiKey, body: rawBody, iat })}` },
      });
    };
    expect(request("event", { status: "completed", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-9", duration: "61", price: "0.01350000" }))
      .toMatchObject({ event: { cost: { providerLegId: "leg-a", micros: 13_500, currency: "EUR", billedSeconds: 61 } } });
    // A price written as a JSON number reads the same; the connect leg's price is kept too.
    expect(request("dial", { status: "completed", direction: "outbound", uuid: "leg-b", conversation_uuid: "CON-9", duration: 61, price: 0.005 }))
      .toMatchObject({ event: { cost: { providerLegId: "leg-b", micros: 5_000, currency: "EUR" } } });
    // Zero is a price (an unanswered leg is free); nothing else that is not a plain decimal is.
    expect(request("event", { status: "completed", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-9", duration: "0", price: "0" }))
      .toMatchObject({ event: { cost: { micros: 0 } } });
    for (const price of ["free", "-1", "1e-7", "", null, "0.1.2"]) {
      const result = request("event", { status: "completed", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-9", duration: "5", price });
      expect(result, String(price)).toMatchObject({ kind: "authenticated" });
      expect((result as { event: { cost?: unknown } }).event.cost, String(price)).toBeUndefined();
    }
    // No leg id, no part; a price on an event that is not a leg's end is not a cost.
    expect((request("event", { status: "completed", direction: "inbound", conversation_uuid: "CON-9", duration: "5", price: "0.01" }) as any).event.cost).toBeUndefined();
    expect((request("dial", { status: "answered", direction: "outbound", uuid: "leg-b", conversation_uuid: "CON-9", price: "0.01" }) as any).event.cost).toBeUndefined();
  });

  it("reads a connect leg's status words as evidence about the caller's call", () => {
    expect(normalizeVonageLegStatus("answered", null)?.observation.settlement).toEqual({ kind: "answered" });
    expect(normalizeVonageLegStatus("completed", 30)?.observation.settlement).toEqual({ kind: "answered" });
    expect(normalizeVonageLegStatus("completed", 0)).toBeNull();
    expect(normalizeVonageLegStatus("completed", null)).toBeNull();
    for (const [status, code] of [
      ["unanswered", "carrier_reported_no_answer"], ["timeout", "carrier_reported_no_answer"], ["busy", "carrier_reported_busy"],
      ["cancelled", "carrier_reported_canceled"], ["rejected", "carrier_reported_rejected"], ["failed", "carrier_reported_failed"],
    ] as const) {
      expect(normalizeVonageLegStatus(status, null)?.observation, status).toMatchObject({
        settlement: { kind: "not_answered", code }, terminal: { connected: false, endedReason: code },
      });
    }
    expect(normalizeVonageLegStatus("machine", null)).toBeNull();
    expect(normalizeVonageLegStatus("started", null)).toBeNull();
  });
});

describe("Vonage answer NCCO", () => {
  it("connects the frozen room by URI alone, from the number that was called", () => {
    const plan = { kind: "sip" as const, uri: "sip:room-1@sip.acalys.test;transport=tcp", username: "digest-user", password: "digest-password", headers: {} };
    const ncco = vonageAnswerNcco(plan, { dialEventUrl: "https://carrier.acalys.test/carrier/vonage/events/a/dial", dialledNumber: "+918012345678" });
    expect(ncco).toEqual([{
      action: "connect", from: "918012345678", timeout: 30, eventType: "asynchronous",
      eventUrl: ["https://carrier.acalys.test/carrier/vonage/events/a/dial"], eventMethod: "POST",
      endpoint: [{ type: "sip", uri: plan.uri }],
    }]);
    expect(JSON.stringify(ncco)).not.toContain("digest-password");
    expect(JSON.stringify(ncco)).not.toContain("digest-user");
    const withHeaders = vonageAnswerNcco({ ...plan, headers: { "x-room": "1" } }, { dialEventUrl: "https://x/dial", dialledNumber: "+918012345678" });
    expect(JSON.stringify(withHeaders)).toContain('"headers":{"x-room":"1"}');
  });
});

describe("Vonage application", () => {
  const spec = carrierApplicationSpec({ applicationId: "tcapp_1", provider: "vonage", publicBaseUrl: "https://carrier.acalys.test/" });
  const owned = {
    id: "0f8f5c4a-1111-4222-8333-444455556666", name: spec.name,
    capabilities: { voice: {
      webhooks: {
        answer_url: { address: `${spec.eventsUrl}/answer`, http_method: "POST" },
        event_url: { address: `${spec.eventsUrl}/event`, http_method: "POST" },
      },
      signed_callbacks: true,
    } },
  };

  it("reports each setting Acalys owns that has drifted, in a fixed order", () => {
    expect(vonageApplicationDrift(owned, spec)).toEqual([]);
    expect(vonageApplicationDrift({ ...owned, name: "other" }, spec)).toEqual(["name"]);
    const change = (patch: Record<string, unknown>) => ({ ...owned, capabilities: { voice: { ...owned.capabilities.voice, ...patch } } });
    expect(vonageApplicationDrift(change({ webhooks: { ...owned.capabilities.voice.webhooks, answer_url: { address: "https://evil.example/a", http_method: "POST" } } }), spec)).toEqual(["answer_url"]);
    expect(vonageApplicationDrift(change({ webhooks: { ...owned.capabilities.voice.webhooks, answer_url: { address: `${spec.eventsUrl}/answer`, http_method: "GET" } } }), spec)).toEqual(["answer_method"]);
    expect(vonageApplicationDrift(change({ webhooks: { ...owned.capabilities.voice.webhooks, event_url: { address: `${spec.eventsUrl}/event`, http_method: "GET" } } }), spec)).toEqual(["event_method"]);
    expect(vonageApplicationDrift(change({ webhooks: { ...owned.capabilities.voice.webhooks, fallback_answer_url: { address: "https://old.example/ncco", http_method: "GET" } } }), spec)).toEqual(["fallback_url"]);
    expect(vonageApplicationDrift(change({ signed_callbacks: false }), spec)).toEqual(["signed_callbacks"]);
    // Vonage's default is signed; an unreported flag is not drift.
    const { signed_callbacks: _flag, ...unflagged } = owned.capabilities.voice;
    expect(vonageApplicationDrift({ ...owned, capabilities: { voice: unflagged } }, spec)).toEqual([]);
    expect(vonageApplicationDrift({ ...owned, capabilities: {} }, spec)).toEqual(["voice_capability"]);
    expect(vonageApplicationDrift({ name: spec.name }, spec)).toEqual(["voice_capability"]);
  });

  it("finds its own application among many by exact name, and never guesses between two", async () => {
    const page = (applications: unknown[], totalPages: number, index: number) => respond(200, {
      page_size: 100, page: index, total_items: 150, total_pages: totalPages, _embedded: { applications },
    });
    const filler = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(from + index).padStart(12, "0")}`, name: `customer-app-${from + index}`,
    }));
    const fetch = vi.fn(async (url: string) => new URL(url).searchParams.get("page") === "1" ? page(filler(1, 100), 2, 1) : page([...filler(101, 49), owned], 2, 2));
    const found = await new VonageApplicationAdapter(credentials, { fetch }).find(spec);
    expect(found).toEqual({ id: owned.id, drift: [] });
    expect(fetch).toHaveBeenCalledTimes(2);

    const twice = vi.fn(async () => respond(200, { page_size: 100, page: 1, total_items: 2, total_pages: 1, _embedded: { applications: [owned, { ...owned, id: "0f8f5c4a-1111-4222-8333-444455557777" }] } }));
    await expect(new VonageApplicationAdapter(credentials, { fetch: twice }).find(spec)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
  });

  it("proves absence only from a complete answer", async () => {
    const empty = new VonageApplicationAdapter(credentials, { fetch: async () => respond(200, { page_size: 100, page: 1, total_items: 0, total_pages: 1 }) });
    await expect(empty.find(spec)).resolves.toBeNull();
    // An envelope with neither a list nor a zero total is not an answer.
    const odd = new VonageApplicationAdapter(credentials, { fetch: async () => respond(200, { page_size: 100 }) });
    await expect(odd.find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    const unreachable = new VonageApplicationAdapter(credentials, { fetch: async () => respond(503) });
    await expect(unreachable.find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    // A scan that never reaches its last page cannot prove there is none.
    const endless = new VonageApplicationAdapter(credentials, {
      fetch: async () => respond(200, { page_size: 100, page: 1, total_items: 9999, total_pages: 9999, _embedded: { applications: Array.from({ length: 100 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, name: "x" })) } }),
    });
    await expect(endless.find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
  });

  it("creates with signed callbacks and never reads the one-time private key", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(201, { ...owned, keys: { private_key: "-----SECRET-----" } }));
    const created = await new VonageApplicationAdapter(credentials, { fetch }).create(spec);
    expect(created).toEqual({ id: owned.id });
    expect(JSON.stringify(created)).not.toContain("SECRET");
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.nexmo.com/v2/applications");
    expect(JSON.parse(String(init.body))).toEqual({
      name: spec.name,
      capabilities: { voice: { webhooks: {
        answer_url: { address: `${spec.eventsUrl}/answer`, http_method: "POST" },
        event_url: { address: `${spec.eventsUrl}/event`, http_method: "POST" },
      }, signed_callbacks: true } },
    });
    await expect(new VonageApplicationAdapter(credentials, { fetch: async () => respond(201, { name: "x" }) }).create(spec)).rejects.toThrow();
  });

  it("deletes idempotently and reads a vanished application as gone", async () => {
    await expect(new VonageApplicationAdapter(credentials, { fetch: async () => respond(404) }).delete(owned.id)).resolves.toBeUndefined();
    await expect(new VonageApplicationAdapter(credentials, { fetch: async () => respond(404) }).get(owned.id, spec)).resolves.toBeNull();
    await expect(new VonageApplicationAdapter(credentials, { fetch: async () => respond(200, owned) }).get(owned.id, spec)).resolves.toEqual({ id: owned.id, drift: [] });
  });
});

describe("Vonage numbers", () => {
  it("reads a number's routing from its record", () => {
    expect(vonageNumberRecord({ country: "IN", msisdn: "918012345678", features: ["VOICE", "SMS"], app_id: "ABC-1" }))
      .toEqual({ id: "IN:918012345678", phoneNumber: "+918012345678", connectionId: "abc-1", diversions: [], active: true, status: "voice_enabled" });
    expect(vonageNumberRecord({ country: "IN", msisdn: "918012345678", features: ["VOICE"], voiceCallbackType: "app", voiceCallbackValue: "abc-2" })?.connectionId).toBe("abc-2");
    // Forwarding to a SIP URI or a phone names no application.
    expect(vonageNumberRecord({ country: "IN", msisdn: "918012345678", features: ["VOICE"], voiceCallbackType: "sip", voiceCallbackValue: "sip:x@y" })?.connectionId).toBe("");
    expect(vonageNumberRecord({ country: "IN", msisdn: "918012345678", features: ["SMS"] })).toMatchObject({ active: false, status: "voice_disabled" });
    expect(vonageNumberRecord({ country: "in", msisdn: "918012345678" })).toBeNull();
    expect(vonageNumberRecord({ country: "IN", msisdn: "12" })).toBeNull();
  });

  it("observes only the exact number, and reads an empty account as none", async () => {
    const numbers = (list: unknown, count = 1) => new VonageNumberAdminAdapter(credentials, { fetch: async () => respond(200, { count, ...(list === undefined ? {} : { numbers: list }) }) });
    await expect(numbers(undefined, 0).observe("+918012345678")).resolves.toBeNull();
    await expect(numbers(undefined, 3).observe("+918012345678")).rejects.toBeInstanceOf(CarrierUnavailableError);
    await expect(numbers("nope").observe("+918012345678")).rejects.toBeInstanceOf(CarrierUnavailableError);
    // The search matches loosely: a longer number that contains the digits is not the record.
    await expect(numbers([{ country: "IN", msisdn: "9180123456789", features: ["VOICE"] }]).observe("+918012345678")).resolves.toBeNull();
    const found = await numbers([
      { country: "IN", msisdn: "9180123456789", features: ["VOICE"] },
      { country: "IN", msisdn: "918012345678", features: ["VOICE"], app_id: "abc" },
    ]).observe("+918012345678");
    expect(found).toMatchObject({ id: "IN:918012345678", connectionId: "abc" });
    await expect(numbers([{ country: "IN", msisdn: "918012345678" }, { country: "GB", msisdn: "918012345678" }]).observe("+918012345678"))
      .rejects.toBeInstanceOf(CarrierUnavailableError);
  });

  it("links and detaches through the form-encoded update, reading the error code in the body", async () => {
    const record = { id: "IN:918012345678", phoneNumber: "+918012345678", connectionId: "", diversions: [], active: true, status: "voice_enabled" };
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { "error-code": "200" }));
    const adapter = new VonageNumberAdminAdapter(credentials, { fetch });
    await adapter.apply(record, { connectionId: "abc" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rest.nexmo.com/number/update");
    expect(init.headers).toMatchObject({ "content-type": "application/x-www-form-urlencoded" });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      country: "IN", msisdn: "918012345678", app_id: "abc", voiceCallbackType: "app", voiceCallbackValue: "abc",
    });
    await adapter.apply({ ...record, connectionId: "abc" }, { connectionId: "" });
    expect(Object.fromEntries(new URLSearchParams(String(fetch.mock.calls[1]![1].body)))).toEqual({ country: "IN", msisdn: "918012345678", app_id: "" });
    // Already routed as desired: nothing is sent.
    await adapter.apply({ ...record, connectionId: "abc" }, { connectionId: "abc" });
    expect(fetch).toHaveBeenCalledTimes(2);
    // A refusal arrives as a 200 with another code; a missing code is an unreadable answer.
    await expect(new VonageNumberAdminAdapter(credentials, { fetch: async () => respond(200, { "error-code": "420" }) }).apply(record, { connectionId: "abc" }))
      .rejects.toThrow("rejected");
    await expect(new VonageNumberAdminAdapter(credentials, { fetch: async () => respond(200, {}) }).apply(record, { connectionId: "abc" }))
      .rejects.toBeInstanceOf(CarrierUnavailableError);
    await expect(new VonageNumberAdminAdapter(credentials, { fetch: async () => respond(503) }).apply(record, { connectionId: "abc" }))
      .rejects.toBeInstanceOf(CarrierUnavailableError);
  });
});

describe("Vonage signalling trust", () => {
  it("names well-formed public ranges, admitted by room token", () => {
    const spec = telephonyProviderSpec("vonage")!;
    const addresses = spec.inboundSignalling!.addresses;
    expect(addresses.length).toBeGreaterThan(0);
    for (const entry of addresses) {
      const [address, prefix, ...rest] = entry.split("/");
      expect(rest).toEqual([]);
      const octets = address!.split(".").map(Number);
      expect(octets).toHaveLength(4);
      expect(octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255), entry).toBe(true);
      const bits = Number(prefix);
      expect(bits >= 16 && bits <= 32, entry).toBe(true);
      // Written by its network address, so what is allowed is what is read.
      const numeric = octets.reduce((sum, octet) => sum * 256 + octet, 0);
      expect(numeric % 2 ** (32 - bits), entry).toBe(0);
      // Never a private or loopback range.
      expect([10, 127, 169, 172, 192, 0].includes(octets[0]!) && !(octets[0] === 192 && octets[1] !== 168), entry).toBe(false);
    }
    expect(trustedAddresses(carrierTrustKey("vonage"))).toEqual(addresses);
    expect(trustedAdmission(carrierTrustKey("vonage"))).toBe("room_token");
    expect(spec.inboundSignalling!.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
