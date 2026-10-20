import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeVobizHangupCause,
  verifyVobizSignature,
  VOBIZ_DIAL_CALLBACK_VARIANT,
  vobizE164,
  vobizRequestIsSigned,
  vobizSignatureBase,
  VobizWebhookAdapter,
} from "../../src/modules/telephony/providers/vobiz/vobiz-webhook.adapter.js";
import { VobizCallFactsAdapter, VobizCallsApi, vobizLiveCallMatches } from "../../src/modules/telephony/providers/vobiz/vobiz-calls.js";
import { VobizApplicationAdapter, vobizApplicationDrift, vobizApplicationUrls } from "../../src/modules/telephony/providers/vobiz/vobiz-application.adapter.js";
import { VobizNumberAdminAdapter } from "../../src/modules/telephony/providers/vobiz/vobiz-number-admin.adapter.js";
import { vobizAnswerDocument, vobizRefusalDocument } from "../../src/modules/calls/inbound/vobiz-inbound.xml.js";
import { carrierApplicationSpec } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { applicationNumberMismatches } from "../../src/modules/telephony/carrier-application/application-number.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { CarrierPermissionError, CarrierUnavailableError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import {
  applicationRoutedNumberAdminFactory,
  carrierApplicationBinding,
  carrierCallFactsFactory,
  carrierWebhookAdapterFactory,
} from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import type { CarrierWebhookRequest } from "../../src/modules/telephony/providers/carrier-webhook-adapter.js";

const credentials = { authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };
const url = "https://acalys.example/carrier/vobiz/events/tcapp_01/answer";
const nonce = "12345678901234567890";

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sign(target: string, requestNonce: string, token = credentials.authToken): string {
  return createHmac("sha256", token).update(`${target}.${requestNonce}`).digest("base64");
}

function request(params: Record<string, string>, options: {
  eventKind?: "inbound_call" | "voice_status"; variant?: string; target?: string; nonce?: string; token?: string;
} = {}): CarrierWebhookRequest {
  const target = options.target ?? url;
  const requestNonce = options.nonce ?? nonce;
  return {
    form: "form",
    eventKind: options.eventKind ?? "inbound_call",
    canonicalUrl: target,
    signature: "",
    params,
    headers: { "x-vobiz-signature-v3": sign(target, requestNonce, options.token), "x-vobiz-signature-v3-nonce": requestNonce },
    ...(options.variant ? { variant: options.variant } : {}),
  };
}

const startApp = { CallUUID: "call-1", From: "919812345678", To: "+918012345678", Direction: "inbound", Event: "StartApp", CallStatus: "in-progress" };

describe("the Vobiz signature", () => {
  it("is HMAC-SHA256 over the URL, a dot and the nonce -- and nothing in the body", () => {
    expect(vobizSignatureBase(url, nonce)).toBe(`${url}.${nonce}`);
    const signature = sign(url, nonce);
    expect(verifyVobizSignature({ authToken: credentials.authToken, url, signature, nonce })).toBe(true);
    // Another route, another nonce, another token: each breaks it.
    expect(verifyVobizSignature({ authToken: credentials.authToken, url: url.replace("answer", "hangup"), signature, nonce })).toBe(false);
    expect(verifyVobizSignature({ authToken: credentials.authToken, url, signature, nonce: "12345678901234567891" })).toBe(false);
    expect(verifyVobizSignature({ authToken: "another-token-entirely", url, signature, nonce })).toBe(false);
    // V2 (no dot) is not accepted as V3.
    const v2 = createHmac("sha256", credentials.authToken).update(`${url}${nonce}`).digest("base64");
    expect(verifyVobizSignature({ authToken: credentials.authToken, url, signature: v2, nonce })).toBe(false);
  });

  it("refuses missing or malformed headers without computing anything", () => {
    for (const [signature, requestNonce] of [
      [undefined, nonce], [sign(url, nonce), undefined], ["", nonce], [sign(url, nonce), "not-digits"],
      [sign(url, nonce), "1".repeat(65)], [`${sign(url, nonce)},${sign(url, nonce)}`, nonce],
    ] as const) {
      expect(verifyVobizSignature({ authToken: credentials.authToken, url, signature, nonce: requestNonce })).toBe(false);
    }
    expect(vobizRequestIsSigned({ "x-vobiz-signature-v3": "a", "x-vobiz-signature-v3-nonce": "1" })).toBe(true);
    expect(vobizRequestIsSigned({ "x-vobiz-signature-v3": "a" })).toBe(false);
    expect(vobizRequestIsSigned(undefined)).toBe(false);
  });
});

describe("reading Vobiz callbacks", () => {
  const adapter = new VobizWebhookAdapter(credentials);

  it("reads an inbound StartApp as a call to admit, with a replay guard bound to the whole request", () => {
    const result = adapter.authenticateAndNormalize(request(startApp));
    expect(result).toMatchObject({
      kind: "authenticated",
      event: { kind: "inbound_call", provider: "vobiz", accountIdentifier: credentials.authId, providerCallId: "call-1", to: "+918012345678", from: "+919812345678" },
      replayGuard: { nonce },
    });
    if (result.kind !== "authenticated") throw new Error("unreachable");
    // The same signature on another body is the same nonce with another request: a different digest.
    const forged = adapter.authenticateAndNormalize(request({ ...startApp, To: "+918000000000" }));
    if (forged.kind !== "authenticated") throw new Error("unreachable");
    expect(forged.replayGuard!.nonce).toBe(result.replayGuard!.nonce);
    expect(forged.replayGuard!.requestDigest).not.toBe(result.replayGuard!.requestDigest);
    // A retry Vobiz re-signs with a fresh nonce is still the same ledger event.
    const retried = adapter.authenticateAndNormalize(request(startApp, { nonce: "99999999999999999999" }));
    if (retried.kind !== "authenticated") throw new Error("unreachable");
    expect(retried.evidence.identity).toEqual(result.evidence.identity);
    expect(retried.replayGuard!.requestDigest).not.toBe(result.replayGuard!.requestDigest);
  });

  it("ignores progress and calls Vobiz placed itself, and rejects what cannot be a call", () => {
    expect(adapter.authenticateAndNormalize(request({ ...startApp, Event: "Ring" }))).toMatchObject({ kind: "authenticated_ignored" });
    expect(adapter.authenticateAndNormalize(request({ ...startApp, Direction: "outbound" }))).toMatchObject({ kind: "authenticated_ignored" });
    expect(adapter.authenticateAndNormalize(request({ ...startApp, To: "not-a-number" }))).toEqual({ kind: "rejected" });
    expect(adapter.authenticateAndNormalize(request({ ...startApp, CallUUID: "" }))).toEqual({ kind: "rejected" });
    expect(adapter.authenticateAndNormalize(request(startApp, { token: "someone-elses-token" }))).toEqual({ kind: "rejected" });
    expect(adapter.authenticateAndNormalize({ form: "signed_body", rawBody: Buffer.from("{}"), headers: {}, receivedAt: new Date() }))
      .toEqual({ kind: "rejected" });
  });

  it("reads the caller's hangup at either URL as a status", () => {
    const hangupUrl = url.replace("answer", "hangup");
    for (const [params, eventKind, target] of [
      [{ CallUUID: "call-1", Event: "Hangup", HangupCause: "NORMAL_CLEARING" }, "voice_status", hangupUrl],
      [{ CallUUID: "call-1", HangupCause: "NORMAL_CLEARING" }, "voice_status", hangupUrl],
      [{ CallUUID: "call-1", Event: "Hangup", HangupCause: "NORMAL_CLEARING" }, "inbound_call", url],
    ] as const) {
      expect(adapter.authenticateAndNormalize(request(params, { eventKind, target }))).toMatchObject({
        kind: "authenticated",
        event: { kind: "voice_status", providerCallId: "call-1", observation: { terminal: { connected: true } } },
      });
    }
  });

  it("reads the leg into LiveKit: answered, failed before connecting, or its ordinary end (ignored)", () => {
    const dialUrl = url.replace("answer", "dial");
    const dial = (params: Record<string, string>) =>
      adapter.authenticateAndNormalize(request(params, { eventKind: "voice_status", variant: VOBIZ_DIAL_CALLBACK_VARIANT, target: dialUrl }));
    expect(dial({ Event: "DialAnswer", DialALegUUID: "call-1", DialBLegUUID: "b-1" })).toMatchObject({
      kind: "authenticated", event: { providerCallId: "call-1", observation: { settlement: { kind: "answered" } } },
    });
    expect(dial({ Event: "DialConnected", DialALegUUID: "call-1" })).toMatchObject({ event: { observation: { settlement: { kind: "answered" } } } });
    expect(dial({ Event: "DialHangup", DialALegUUID: "call-1", DialBLegHangupCause: "NO_ANSWER" })).toMatchObject({
      event: { observation: { settlement: { kind: "not_answered", code: "carrier_reported_no_answer" } } },
    });
    expect(dial({ Event: "DialHangup", DialALegUUID: "call-1", DialBLegHangupCause: "NORMAL_CLEARING" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(dial({ Event: "DialDigitsMatch", DialALegUUID: "call-1" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(dial({ Event: "DialAnswer" })).toEqual({ kind: "rejected" });
  });

  it("maps hangup causes conservatively", () => {
    expect(normalizeVobizHangupCause("normal_clearing").observation).toMatchObject({ terminal: { connected: true } });
    expect(normalizeVobizHangupCause("USER_BUSY")).toMatchObject({ status: "busy", observation: { settlement: { kind: "not_answered" } } });
    expect(normalizeVobizHangupCause("ORIGINATOR_CANCEL").status).toBe("canceled");
    expect(normalizeVobizHangupCause("SOMETHING_NEW")).toMatchObject({
      status: "other", observation: { settlement: { kind: "inconclusive" }, terminal: { connected: false } },
    });
    expect(vobizE164("918012345678")).toBe("+918012345678");
    expect(vobizE164("+918012345678")).toBe("+918012345678");
    for (const bad of ["08012345678", "", "+0123", "91 80123", undefined]) expect(vobizE164(bad)).toBeNull();
    expect(carrierWebhookAdapterFactory("vobiz")).toBeDefined();
  });
});

describe("confirming a call with Vobiz's API", () => {
  it("reads a live call, account-scoped, and tells 'not live' from 'could not ask'", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, {
      call_uuid: "call-1", direction: "inbound", from: "919812345678", to: "918012345678", call_status: "in-progress",
    }));
    await expect(new VobizCallsApi(credentials, { fetch }).liveCall("call-1")).resolves.toEqual({
      kind: "live", call: { direction: "inbound", from: "+919812345678", to: "+918012345678", status: "in-progress" },
    });
    expect(fetch.mock.calls[0]![0]).toBe(`https://api.vobiz.ai/api/v1/Account/${credentials.authId}/Call/call-1/?status=live`);
    const live = (status: number, body: unknown = {}) => new VobizCallsApi(credentials, { fetch: async () => respond(status, body) }).liveCall("call-1");
    await expect(live(404)).resolves.toEqual({ kind: "not_live" });
    await expect(live(503)).resolves.toEqual({ kind: "unavailable" });
    await expect(live(401)).resolves.toEqual({ kind: "unavailable" });
    // An answer about some other call is no answer.
    await expect(live(200, { call_uuid: "call-2", direction: "inbound" })).resolves.toEqual({ kind: "unavailable" });
  });

  it("matches only an inbound call to and from exactly the numbers claimed", () => {
    const call = { direction: "inbound" as const, from: "+919812345678", to: "+918012345678", status: "in-progress" };
    expect(vobizLiveCallMatches(call, { to: "+918012345678", from: "+919812345678" })).toBe(true);
    expect(vobizLiveCallMatches(call, { to: "+918000000000", from: "+919812345678" })).toBe(false);
    expect(vobizLiveCallMatches(call, { to: "+918012345678", from: "+910000000000" })).toBe(false);
    expect(vobizLiveCallMatches({ ...call, direction: "outbound" }, { to: "+918012345678", from: "+919812345678" })).toBe(false);
    expect(vobizLiveCallMatches({ ...call, from: null }, { to: "+918012345678", from: "" })).toBe(true);
  });

  it("reads how a call ended and what it cost from the CDR, in the account's currency", async () => {
    const lookup = (body: unknown, status = 200) =>
      new VobizCallFactsAdapter(credentials, { fetch: async () => respond(status, body) }).lookup("call-1");
    await expect(lookup({ success: true, data: { uuid: "call-1", billsec: 60, total_cost: 0.3, currency: "INR", hangup_cause: "NORMAL_CLEARING" } }))
      .resolves.toEqual({ kind: "found", record: { status: "completed", durationSeconds: 60, answeredBy: null, price: { micros: 300_000, currency: "INR" } } });
    // Binary floats are fixed to six places, not refused for their noise.
    await expect(lookup({ data: { uuid: "call-1", billsec: 1, total_cost: 0.1 + 0.2, currency: "INR", hangup_cause: "NORMAL_CLEARING" } }))
      .resolves.toMatchObject({ record: { price: { micros: 300_000 } } });
    await expect(lookup({ data: { uuid: "call-1", billsec: 0, total_cost: 0, currency: "INR", hangup_cause: "USER_BUSY" } }))
      .resolves.toMatchObject({ record: { status: "busy", price: { micros: 0, currency: "INR" } } });
    await expect(lookup({ data: { uuid: "call-1", billsec: 0, total_cost: 0.1, currency: "rupees" } })).resolves.toMatchObject({ record: { price: null } });
    await expect(lookup({}, 404)).resolves.toEqual({ kind: "unavailable", permanent: false });
    await expect(lookup({}, 401)).resolves.toEqual({ kind: "unavailable", permanent: true });
    await expect(lookup({ data: [] })).resolves.toEqual({ kind: "unavailable", permanent: false });
    await expect(lookup({ data: { uuid: "call-2" } })).resolves.toEqual({ kind: "unavailable", permanent: false });
    expect(carrierCallFactsFactory("vobiz")).toBeDefined();
  });
});

describe("the Vobiz application", () => {
  const spec = carrierApplicationSpec({ applicationId: "tcapp_01", provider: "vobiz", publicBaseUrl: "https://acalys.example" });
  const urls = vobizApplicationUrls(spec);
  const remote = (overrides: Record<string, unknown> = {}) => ({
    app_id: "20577609616603585", app_name: spec.name, answer_url: urls.answer, answer_method: "POST", hangup_url: urls.hangup,
    hangup_method: "POST", fallback_answer_url: null, enabled: true, default_app: false, default_number_app: false,
    default_endpoint_app: false, public_uri: false, ...overrides,
  });

  it("owns its answer and hangup routes, and never catches calls Acalys did not attach", () => {
    expect(spec.name).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(vobizApplicationDrift(remote(), spec)).toEqual([]);
    expect(vobizApplicationDrift(remote({
      answer_url: "https://previous.example/a", hangup_url: urls.answer, fallback_answer_url: "https://previous.example/f",
      enabled: false, default_number_app: true, public_uri: true,
    }), spec)).toEqual(["answer_url", "hangup_url", "fallback_url", "enabled", "default_app", "public_uri"]);
  });

  it("pages through every application for the exact name, and fails closed on a scan it cannot finish", async () => {
    const page = (offset: number) => Array.from({ length: offset === 0 ? 100 : 2 }, (_, index) =>
      remote({ app_id: String(offset + index), app_name: offset === 100 && index === 1 ? spec.name : `other-${offset + index}` }));
    const fetch = vi.fn(async (target: string) => respond(200, { objects: page(Number(new URL(target).searchParams.get("offset"))) }));
    await expect(new VobizApplicationAdapter(credentials, { fetch }).find(spec)).resolves.toEqual({ id: "101", drift: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    const endless = async () => respond(200, { objects: page(0) });
    await expect(new VobizApplicationAdapter(credentials, { fetch: endless }).find(spec)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(new VobizApplicationAdapter(credentials, { fetch: async () => respond(200, { objects: [remote(), remote()] }) }).find(spec))
      .rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    await expect(new VobizApplicationAdapter(credentials, { fetch: async () => respond(200, {}) }).find(spec))
      .rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
  });

  it("creates and updates with every setting Acalys owns, under Vobiz's own headers", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(201, { app_id: "99", message: "created" }));
    const adapter = new VobizApplicationAdapter(credentials, { fetch });
    await expect(adapter.create(spec)).resolves.toEqual({ id: "99" });
    await adapter.update("99", spec);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
      app_name: spec.name, answer_url: urls.answer, answer_method: "POST", hangup_url: urls.hangup, hangup_method: "POST",
      fallback_answer_url: null, enabled: true, default_app: false, default_number_app: false, default_endpoint_app: false, public_uri: false,
    });
    expect(fetch.mock.calls[1]![0]).toBe(`https://api.vobiz.ai/api/v1/Account/${credentials.authId}/Application/99/`);
    expect(fetch.mock.calls[1]![1].headers).toMatchObject({ "x-auth-id": credentials.authId });
    await expect(new VobizApplicationAdapter(credentials, { fetch: async () => respond(401) }).get("1", spec)).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(new VobizApplicationAdapter(credentials, { fetch: async () => respond(404) }).delete("1")).resolves.toBeUndefined();
    expect(carrierApplicationBinding("vobiz")).toMatchObject({ settingsVersion: "vobiz-app.v1", eventsNameApplication: false });
  });
});

describe("Vobiz numbers", () => {
  const item = (overrides: Record<string, unknown> = {}) => ({
    e164: "+918012345678", account_id: credentials.authId, application_id: "old", status: "active", voice_enabled: true,
    capabilities: { voice: true }, is_blocked: false, ...overrides,
  });

  it("observes only the exact number this very account owns", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { items: [
      item({ e164: "+9180123456789" }), item({ account_id: "SA_CHILD001" }), item(),
    ] }));
    const record = await new VobizNumberAdminAdapter(credentials, { fetch }).observe("+918012345678");
    expect(record).toEqual({ id: "+918012345678", phoneNumber: "+918012345678", connectionId: "old", diversions: [], active: true, status: "active" });
    expect(new URL(fetch.mock.calls[0]![0]).searchParams.get("search")).toBe("+918012345678");
    const only = (items: unknown[]) => new VobizNumberAdminAdapter(credentials, { fetch: async () => respond(200, { items }) }).observe("+918012345678");
    // A subaccount's number is not this account's to route.
    await expect(only([item({ account_id: "SA_CHILD001" })])).resolves.toBeNull();
    await expect(only([])).resolves.toBeNull();
    await expect(only([item(), item()])).rejects.toBeInstanceOf(CarrierUnavailableError);
    for (const inactive of [{ status: "pending_release" }, { is_blocked: true }, { voice_enabled: false }, { capabilities: { voice: false } }]) {
      const observed = await only([item(inactive)]);
      expect(applicationNumberMismatches({ connectionId: "old" }, observed!), JSON.stringify(inactive)).toEqual(["number_status"]);
    }
  });

  it("attaches through the number's application resource, and detaches idempotently", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { message: "ok" }));
    const adapter = new VobizNumberAdminAdapter(credentials, { fetch });
    const record = { id: "+918012345678", phoneNumber: "+918012345678", connectionId: "old", diversions: [], active: true, status: "active" };
    await adapter.apply(record, { connectionId: "app-9" });
    expect(fetch.mock.calls[0]![0]).toBe(`https://api.vobiz.ai/api/v1/Account/${credentials.authId}/numbers/%2B918012345678/application`);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ application_id: "app-9" });
    await adapter.apply(record, { connectionId: "" });
    expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "DELETE" });
    await adapter.apply({ ...record, connectionId: "app-9" }, { connectionId: "app-9" });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(new VobizNumberAdminAdapter(credentials, { fetch: async () => respond(404) }).apply(record, { connectionId: "" })).resolves.toBeUndefined();
    await expect(new VobizNumberAdminAdapter(credentials, { fetch: async () => respond(403) }).observe("+918012345678"))
      .rejects.toBeInstanceOf(CarrierPermissionError);
    expect(applicationRoutedNumberAdminFactory("vobiz")).toBeDefined();
  });
});

describe("Vobiz XML", () => {
  const plan = { kind: "sip" as const, uri: "sip:room-1@x.sip.livekit.cloud;transport=tcp", username: "acalys-in", password: "digest-secret", headers: {} };

  it("dials the frozen room by URI alone -- never the digest credential, never a caller id", () => {
    const document = vobizAnswerDocument(plan, { dialCallbackUrl: "https://acalys.example/carrier/vobiz/events/tcapp_01/dial?a=1&b=2" });
    expect(document).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + '<Dial callbackUrl="https://acalys.example/carrier/vobiz/events/tcapp_01/dial?a=1&amp;b=2" callbackMethod="POST" timeout="30">'
      + "<User>sip:room-1@x.sip.livekit.cloud;transport=tcp</User></Dial></Response>",
    );
    expect(document).not.toContain("digest-secret");
    expect(document).not.toContain("acalys-in");
    expect(document).not.toContain("callerId");
  });

  it("refuses unanswered, as declined or busy", () => {
    expect(vobizRefusalDocument("reject")).toContain('<Response><Hangup reason="rejected"/></Response>');
    expect(vobizRefusalDocument("busy")).toContain('<Hangup reason="busy"/>');
  });
});
