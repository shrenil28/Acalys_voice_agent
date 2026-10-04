import { describe, expect, it } from "vitest";
import { TelnyxMessagingClient } from "../../src/modules/messaging/providers/telnyx/telnyx-messaging.client.js";
import { TelnyxMessagingProfilePort, telnyxProfileDrift } from "../../src/modules/messaging/providers/telnyx/telnyx-messaging-profile.port.js";
import { TelnyxSmsProviderAdapter } from "../../src/modules/messaging/providers/telnyx/telnyx-sms-provider.adapter.js";
import { telnyxDeliveryState, telnyxFailure } from "../../src/modules/messaging/providers/telnyx/telnyx-sms-vocabulary.js";
import { MessagingBindingAmbiguousError, MessagingBindingRefusedError, MessagingBindingUnavailableError } from "../../src/modules/messaging/messaging-binding.port.js";
import { smsUsable } from "../../src/modules/messaging/sms-capabilities.js";
import { FakeTelnyx, telnyxEvent, telnyxKeyPair, telnyxSignature } from "../helpers/fake-telnyx.js";

/**
 * SMS phase 3B: Telnyx behind the SMS provider contract, unit by unit -- signatures over the exact
 * bytes inside a five-minute window, the payloads Telnyx documents and nothing else, sends that are
 * never repeated, delivery states, capabilities, and the messaging profile Acalys owns.
 */

const keys = telnyxKeyPair();
const other = telnyxKeyPair();
const API_KEY = `KEY${"a".repeat(40)}`;
const credentials = { apiKey: API_KEY, publicKey: keys.publicKey };
const NOW = 1_790_000_000;
const MESSAGE = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

function adapter(fake?: FakeTelnyx) {
  const telnyx = new TelnyxSmsProviderAdapter();
  telnyx.now = () => new Date(NOW * 1000);
  if (fake) {
    telnyx.clients = (key) => new TelnyxMessagingClient(key, { fetch: fake.fetch });
    telnyx.profiles = (key) => new TelnyxMessagingProfilePort(key, { fetch: fake.fetch });
  }
  return telnyx;
}

const inbound = (payload: Record<string, unknown> = {}, id?: string) => telnyxEvent("message.received", {
  id: MESSAGE, direction: "inbound", type: "SMS", text: "STOP",
  from: { phone_number: "+14155559001" }, to: [{ phone_number: "+14155550177", status: "webhook_delivered" }], media: [], ...payload,
}, id);

function request(body: string, timestamp = NOW, privateKey = keys.privateKey) {
  const headers = telnyxSignature(privateKey, body, timestamp);
  return { canonicalUrl: "", headers, rawBody: Buffer.from(body, "utf8"), credentials };
}

describe("Telnyx webhook signatures (Ed25519 over timestamp|body)", () => {
  it("accepts the account's own signature over the exact bytes", async () => {
    expect(await adapter().verifyInboundWebhook(request(inbound()))).toEqual({ verified: true });
    expect(await adapter().verifyDeliveryWebhook(request(inbound()))).toEqual({ verified: true });
  });

  it("refuses a signature by another account's key", async () => {
    expect(await adapter().verifyInboundWebhook(request(inbound(), NOW, other.privateKey))).toEqual({ verified: false });
  });

  it("refuses a body changed by a single byte after signing", async () => {
    const body = inbound();
    const signed = request(body);
    expect(await adapter().verifyInboundWebhook({ ...signed, rawBody: Buffer.from(body.replace("STOP", "STAY"), "utf8") })).toEqual({ verified: false });
    // Re-serialized JSON is not the signed message either.
    expect(await adapter().verifyInboundWebhook({ ...signed, rawBody: Buffer.from(JSON.stringify(JSON.parse(body), null, 1), "utf8") })).toEqual({ verified: false });
  });

  it("refuses a stale or future timestamp, even under a valid signature (replay window)", async () => {
    expect(await adapter().verifyInboundWebhook(request(inbound(), NOW - 301))).toEqual({ verified: false });
    expect(await adapter().verifyInboundWebhook(request(inbound(), NOW + 301))).toEqual({ verified: false });
    expect(await adapter().verifyInboundWebhook(request(inbound(), NOW - 299))).toEqual({ verified: true });
  });

  it("refuses a timestamp the signature was not made over", async () => {
    const signed = request(inbound(), NOW - 10);
    expect(await adapter().verifyInboundWebhook({ ...signed, headers: { ...signed.headers, "telnyx-timestamp": String(NOW) } })).toEqual({ verified: false });
  });

  it("refuses missing or malformed headers, and a body without the bytes", async () => {
    const signed = request(inbound());
    for (const headers of [
      { "telnyx-timestamp": String(NOW) },
      { "telnyx-signature-ed25519": signed.headers["telnyx-signature-ed25519"] },
      { ...signed.headers, "telnyx-signature-ed25519": "not base64!" },
      { ...signed.headers, "telnyx-timestamp": "yesterday" },
    ]) {
      expect(await adapter().verifyInboundWebhook({ ...signed, headers })).toEqual({ verified: false });
    }
    expect(await adapter().verifyInboundWebhook({ ...signed, rawBody: undefined })).toEqual({ verified: false });
    expect(await adapter().verifyInboundWebhook({ ...signed, credentials: { apiKey: API_KEY } as never })).toEqual({ verified: false });
  });
});

describe("Telnyx payloads", () => {
  it("reads an inbound text, its event id and Telnyx's own opt-out signal", async () => {
    const texts = await adapter().parseInboundWebhook(request(inbound({ autoresponse_type: "STOP" }, "evt-1")));
    expect(texts).toEqual([expect.objectContaining({
      provider: "telnyx", providerMessageId: MESSAGE, providerEventId: "evt-1", from: "+14155559001", to: "+14155550177", text: "STOP", providerSignal: "opt_out",
    })]);
    expect((await adapter().parseInboundWebhook(request(inbound({ autoresponse_type: "START" }))))[0]!.providerSignal).toBe("opt_in");
    expect((await adapter().parseInboundWebhook(request(inbound())))[0]!.providerSignal).toBeUndefined();
  });

  it("describes MMS media without fetching it, and drops senders it cannot attribute", async () => {
    const [text] = await adapter().parseInboundWebhook(request(inbound({ type: "MMS", media: [{ url: "https://media.telnyx.com/a.png", content_type: "image/png", size: 10 }] })));
    expect(text!.media).toEqual([{ url: "https://media.telnyx.com/a.png", contentType: "image/png", sizeBytes: 10 }]);
    expect(await adapter().parseInboundWebhook(request(inbound({ from: { phone_number: "ACME" } })))).toEqual([]);
    expect(await adapter().parseInboundWebhook(request(inbound({ id: "not-a-uuid" })))).toEqual([]);
    expect(await adapter().parseInboundWebhook(request(telnyxEvent("message.sent", { id: MESSAGE, direction: "outbound" })))).toEqual([]);
    expect(await adapter().parseInboundWebhook(request("{\"data\":{\"record_type\":\"call\"}}"))).toEqual([]);
  });

  it("reads delivery reports: states, Telnyx's code beside Acalys' failure, never its text", async () => {
    const report = (status: string, errors: unknown[] = [], type = "message.finalized") => adapter().parseDeliveryWebhook(request(telnyxEvent(type, {
      id: MESSAGE, direction: "outbound", to: [{ phone_number: "+14155559001", status }], errors,
    }, `evt-${status}`)));
    expect(await report("sent", [], "message.sent")).toEqual([expect.objectContaining({ state: "sent", providerEventId: "evt-sent" })]);
    expect((await report("delivered"))[0]).toMatchObject({ state: "delivered" });
    expect((await report("delivered"))[0]!.failure).toBeUndefined();
    expect((await report("delivery_failed", [{ code: "40300", title: "Blocked due to STOP message" }]))[0]).toMatchObject({
      state: "undelivered", failure: { code: "recipient_opted_out", providerCode: "40300", category: "destination_refused" },
    });
    expect((await report("sending_failed", [{ code: "40010" }]))[0]).toMatchObject({ state: "failed", failure: { code: "sender_not_registered", providerCode: "40010" } });
    expect((await report("delivery_unconfirmed"))[0]).toMatchObject({ state: "unknown" });
    expect(JSON.stringify(await report("delivery_failed", [{ code: "40300", title: "Blocked due to STOP message" }]))).not.toContain("Blocked");
  });

  it("maps Telnyx's statuses and error numbers into Acalys' closed vocabulary", () => {
    expect(["queued", "sending", "sent", "delivered", "read", "sending_failed", "delivery_failed", "expired", "delivery_unconfirmed", "new"].map(telnyxDeliveryState))
      .toEqual(["queued", "queued", "sent", "delivered", "delivered", "failed", "undelivered", "undelivered", "unknown", "unknown"]);
    expect(telnyxFailure(40300, "send")).toMatchObject({ code: "recipient_opted_out", retryability: "permanent" });
    expect(telnyxFailure(40329, "send")).toMatchObject({ code: "sender_not_registered", category: "registration" });
    expect(telnyxFailure(40006, "delivery")).toMatchObject({ code: "recipient_unreachable", retryability: "retryable" });
    expect(telnyxFailure(null, "send", 429)).toMatchObject({ code: "carrier_refused", category: "rate_limit", retryability: "retryable" });
    expect(telnyxFailure(99999, "delivery")).toMatchObject({ code: "delivery_failed", providerCode: "99999" });
  });
});

describe("Telnyx sends", () => {
  const send = (telnyx: TelnyxSmsProviderAdapter) => telnyx.send({
    credentials, from: { kind: "e164", address: "+14155550177", providerResourceId: null }, to: "+14155559001", body: "Hello",
    statusCallbackUrl: "https://acalys.example.com/carrier/telnyx/sms-status/msep_x/smsm_y",
  });

  it("sends once, naming Acalys' delivery URL and keeping the profile's URL out of it", async () => {
    const fake = new FakeTelnyx();
    const result = await send(adapter(fake));
    expect(result).toMatchObject({ type: "accepted", state: "queued" });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ method: "POST", path: "/messages" });
    expect(fake.calls[0]!.body).toEqual({
      from: "+14155550177", to: "+14155559001", text: "Hello", type: "SMS",
      webhook_url: "https://acalys.example.com/carrier/telnyx/sms-status/msep_x/smsm_y", use_profile_webhooks: false,
    });
  });

  it("reads a refusal as nothing sent, with Telnyx's code mapped", async () => {
    const fake = new FakeTelnyx();
    fake.refuseNextSend = { status: 400, code: "40300" };
    expect(await send(adapter(fake))).toEqual({ type: "refused", failure: expect.objectContaining({ code: "recipient_opted_out", providerCode: "40300" }) });
    fake.refuseNextSend = { status: 429, code: "10011" };
    expect(await send(adapter(fake))).toMatchObject({ type: "refused", failure: { category: "rate_limit", retryability: "retryable" } });
  });

  it("never reads a lost, late or unreadable answer as 'not sent', and never asks twice", async () => {
    for (const failure of [{ performed: true, kind: "503" as const }, { performed: false, kind: "throw" as const }, { performed: true, kind: "throw" as const }]) {
      const fake = new FakeTelnyx();
      fake.failNext = failure;
      expect(await send(adapter(fake))).toEqual({ type: "outcome_unknown" });
      expect(fake.calls).toHaveLength(1);
    }
    const timeout = new TelnyxSmsProviderAdapter();
    timeout.clients = (key) => new TelnyxMessagingClient(key, { fetch: async () => new Response("", { status: 408 }) });
    expect(await send(timeout)).toEqual({ type: "outcome_unknown" });
    const unreadable = new TelnyxSmsProviderAdapter();
    unreadable.clients = (key) => new TelnyxMessagingClient(key, { fetch: async () => new Response("{\"data\":{\"id\":\"x\"}}", { status: 200 }) });
    expect(await send(unreadable)).toEqual({ type: "outcome_unknown" });
  });

  it("refuses without credentials, and prices from Telnyx's own record", async () => {
    const fake = new FakeTelnyx();
    const telnyx = adapter(fake);
    expect(await telnyx.send({ credentials: null, from: { kind: "e164", address: "+1", providerResourceId: null }, to: "+1", body: "x", statusCallbackUrl: null }))
      .toMatchObject({ type: "refused", failure: { code: "carrier_credentials_unavailable" } });
    await send(telnyx);
    const id = fake.messages[0]!.id as string;
    expect(await telnyx.fetchPrice({ credentials, providerMessageId: id })).toEqual({ status: "pending" });
    fake.messages[0]!.cost = { amount: "0.0040", currency: "USD" };
    expect(await telnyx.fetchPrice({ credentials, providerMessageId: id })).toEqual({ status: "known", amountMicros: 4000, currency: "USD" });
    expect(await telnyx.fetchPrice({ credentials, providerMessageId: "3fa85f64-5717-4562-b3fc-000000000000" })).toEqual({ status: "unavailable" });
  });
});

describe("Telnyx capabilities", () => {
  const at = (country: string | null, senderClass: "long_code" | "10dlc" | "toll_free" | "short_code" | "alphanumeric" | "dlt_header" | "unknown") =>
    new TelnyxSmsProviderAdapter().getCapabilities({ provider: "telnyx", country, senderClass });

  it("claims the US only, tested against a fake, routed through a binding, with no MMS and no short codes", () => {
    for (const senderClass of ["long_code", "10dlc"] as const) {
      expect(at("US", senderClass)).toMatchObject({ implemented: true, certification: "fake_tested", inboundRouting: "provider_binding", registrationType: "a2p_10dlc", mmsOutbound: false, mmsInbound: false });
    }
    expect(at("US", "toll_free")).toMatchObject({ implemented: true, registrationType: "toll_free_verification" });
    expect(smsUsable(at("US", "short_code"))).toBe(false);
    for (const senderClass of ["alphanumeric", "dlt_header", "long_code"] as const) expect(smsUsable(at("IN", senderClass))).toBe(false);
    expect(smsUsable(at("GB", "long_code"))).toBe(false);
    expect(smsUsable(at(null, "long_code"))).toBe(false);
  });

  it("names delivery and binding routes Acalys owns", () => {
    const telnyx = new TelnyxSmsProviderAdapter();
    expect(telnyx.deliveryCallbackPath({ id: "msep_1" } as never, "smsm_1")).toBe("/carrier/telnyx/sms-status/msep_1/smsm_1");
    expect(telnyx.bindingWebhookPath("mpb_1")).toBe("/carrier/telnyx/messaging/mpb_1");
  });
});

describe("The Telnyx messaging profile Acalys owns", () => {
  const spec = { name: "acalys-mpb_1", webhookUrl: "https://acalys.example.com/carrier/telnyx/messaging/mpb_1", allowedDestinations: ["CA", "US"] };
  const port = (fake: FakeTelnyx) => new TelnyxMessagingProfilePort(API_KEY, { fetch: fake.fetch });

  it("creates it shaped as Acalys requires, and reports every setting that drifts", async () => {
    const fake = new FakeTelnyx();
    const { remoteId } = await port(fake).create(spec);
    expect(fake.profiles[0]).toMatchObject({
      name: spec.name, webhook_url: spec.webhookUrl, webhook_failover_url: "", webhook_api_version: "2", enabled: true,
      number_pool_settings: null, url_shortener_settings: null, whitelisted_destinations: ["CA", "US"],
    });
    expect(await port(fake).get(remoteId, spec)).toEqual({ remoteId, drift: [] });
    expect(telnyxProfileDrift({ ...fake.profiles[0], webhook_failover_url: "https://other.example", enabled: false, number_pool_settings: { long_code_weight: 1 }, whitelisted_destinations: ["US", "GB"] }, spec))
      .toEqual(["failover_url", "disabled", "number_pool", "destinations"]);
    expect(telnyxProfileDrift({ ...fake.profiles[0], webhook_url: "https://elsewhere.example", webhook_api_version: "1", url_shortener_settings: { domain: "x" } }, spec))
      .toEqual(["webhook_url", "webhook_api_version", "url_shortener"]);
  });

  it("finds it again by its exact name, and stops on two", async () => {
    const fake = new FakeTelnyx();
    await port(fake).create(spec);
    fake.profiles.push({ ...fake.profiles[0], id: "11111111-1111-1111-1111-111111111111", name: `${spec.name}-copy` });
    expect(await port(fake).find(spec)).toMatchObject({ drift: [] });
    fake.profiles.push({ ...fake.profiles[0], id: "22222222-2222-2222-2222-222222222222" });
    await expect(port(fake).find(spec)).rejects.toBeInstanceOf(MessagingBindingAmbiguousError);
  });

  it("assigns a number by its exact E.164 and takes it off with an empty id, never a null that keeps it", async () => {
    const fake = new FakeTelnyx();
    const { remoteId } = await port(fake).create(spec);
    fake.numbers.push({ id: "100", phone_number: "+14155550177", messaging_profile_id: null }, { id: "101", phone_number: "+141555501770", messaging_profile_id: null });
    expect(await port(fake).observeSender("+14155550177")).toEqual({ resourceId: "100", address: "+14155550177", bindingRemoteId: null });
    await port(fake).assignSender("100", remoteId);
    expect(await port(fake).observeSender("+14155550177")).toMatchObject({ bindingRemoteId: remoteId });
    await port(fake).assignSender("100", null);
    expect(fake.calls.at(-1)!.body).toEqual({ messaging_profile_id: "" });
    expect(await port(fake).observeSender("+14155550177")).toMatchObject({ bindingRemoteId: null });
    expect(await port(fake).observeSender("+14155550199")).toBeNull();
  });

  it("classifies failures by meaning only", async () => {
    const status = (code: number) => new TelnyxMessagingProfilePort(API_KEY, { fetch: async () => new Response("", { status: code }) });
    await expect(status(503).find(spec)).rejects.toBeInstanceOf(MessagingBindingUnavailableError);
    await expect(status(429).find(spec)).rejects.toBeInstanceOf(MessagingBindingUnavailableError);
    await expect(status(401).find(spec)).rejects.toMatchObject({ code: "provider_credentials_refused" });
    await expect(status(422).create(spec)).rejects.toBeInstanceOf(MessagingBindingRefusedError);
    expect(await status(404).get("x", spec)).toBeNull();
  });
});
