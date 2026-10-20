import { describe, expect, it } from "vitest";
import { loggableUrl, serializeRequestForLog } from "../../src/common/http/log-redaction.js";
import { ExotelMessagingClient } from "../../src/modules/messaging/providers/exotel/exotel-messaging.client.js";
import { EXOTEL_SMS_CAPABILITIES, ExotelSmsProviderAdapter } from "../../src/modules/messaging/providers/exotel/exotel-sms-provider.adapter.js";
import { exotelDeliveryReading, exotelSendFailure, exotelSmsType } from "../../src/modules/messaging/providers/exotel/exotel-sms-vocabulary.js";
import { lookupSmsCapabilities, smsUsable } from "../../src/modules/messaging/sms-capabilities.js";
import type { SmsRegulatoryParameters } from "../../src/modules/messaging/sms-domain.js";
import type { ProviderSmsSendInput } from "../../src/modules/messaging/sms-provider-adapter.js";
import { FakeExotel } from "../helpers/fake-exotel.js";

/**
 * SMS phase 4B: Exotel behind the SMS provider contract, unit by unit -- the exact form Exotel's
 * Send SMS API takes, with the body passed through byte for byte and the DLT identities taken only
 * from the verified parameters the core hands in; the account's own cluster; every documented
 * answer, status and DLT failure code; delivery reports that prove only what they can; and an
 * India DLT Header that is outbound only.
 */

const SID = "acalys1";
const KEY = "exotel-api-key-0001";
const TOKEN = "exotel-api-token-0001";
const credentials = { accountSid: SID, apiKey: KEY, apiToken: TOKEN, region: "mumbai" as const };
const REGULATORY: SmsRegulatoryParameters = { scheme: "india_dlt", principalEntityId: "1101234567890123456", contentTemplateId: "1107160000000000001", category: "transactional" };
const CALLBACK = "https://acalys.example/carrier/exotel/sms-status/msep_x/smsm_y/token";

function adapter(fake = new FakeExotel(SID, KEY, TOKEN), hosts: string[] = []) {
  const exotel = new ExotelSmsProviderAdapter();
  exotel.clients = (account) => new ExotelMessagingClient(account, {
    fetch: (input, init) => {
      hosts.push(new URL(input).host);
      return fake.fetch(input, init);
    },
  });
  return { exotel, fake, hosts };
}

function sendInput(values: Partial<ProviderSmsSendInput> = {}): ProviderSmsSendInput {
  return {
    credentials, from: { kind: "alphanumeric", address: "ACALYS", providerResourceId: null }, to: "+919876543210",
    body: "Your OTP is 482913. Do not share it.", statusCallbackUrl: CALLBACK, regulatory: REGULATORY, ...values,
  };
}

describe("the Send SMS request", () => {
  it("is exactly Exotel's documented form: From, To, Body, EncodingType, SmsType, DltEntityId, DltTemplateId, StatusCallback -- nothing else", async () => {
    const { exotel, fake, hosts } = adapter();
    fake.smsSenderIds.add("ACALYS");
    const result = await exotel.send(sendInput());
    expect(result).toMatchObject({ type: "accepted", state: "queued" });
    expect(fake.smsSent).toEqual([{
      From: "ACALYS", To: "+919876543210", Body: "Your OTP is 482913. Do not share it.", EncodingType: "plain", SmsType: "transactional",
      DltEntityId: REGULATORY.principalEntityId, DltTemplateId: REGULATORY.contentTemplateId, StatusCallback: CALLBACK,
    }]);
    // Priority and CustomField have no documented use for Acalys and are never sent.
    expect(Object.keys(fake.smsSent[0]!)).not.toContain("Priority");
    expect(fake.log).toEqual([`POST /v1/Accounts/${SID}/Sms/send.json`]);
    // The account's own cluster: Mumbai.
    expect(hosts).toEqual(["api.in.exotel.com"]);
  });

  it("passes the rendered body through byte for byte: spaces, punctuation, quotes and line breaks are the template's", async () => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    const body = "  Dear Asha,  your order #A-17 ships today; it’s “on time”…\nTrack: https://acal.ys/t/A17 ";
    await exotel.send(sendInput({ body }));
    expect(fake.smsSent[0]!.Body).toBe(body);
    expect(Buffer.from(fake.smsSent[0]!.Body!, "utf8").equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  it.each([
    ["Hindi", "आपका ओटीपी 482913 है। इसे साझा न करें।"],
    ["Gujarati", "તમારો OTP 482913 છે."],
    ["Telugu", "మీ OTP 482913."],
    ["Tamil", "உங்கள் OTP 482913."],
    ["mixed Latin and Indic", "Order A17: आपका पार्सल today 5pm तक"],
    ["emoji", "Your order shipped 📦"],
  ])("sends %s Unicode unchanged, as EncodingType unicode", async (_name, body) => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    await exotel.send(sendInput({ body }));
    expect(fake.smsSent[0]).toMatchObject({ Body: body, EncodingType: "unicode" });
  });

  it("takes the DLT ids only from the verified parameters it is given", async () => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    await exotel.send(sendInput({ regulatory: { ...REGULATORY, principalEntityId: "1109999999999999999", contentTemplateId: "1107999999999999999" } }));
    expect(fake.smsSent[0]).toMatchObject({ DltEntityId: "1109999999999999999", DltTemplateId: "1107999999999999999" });
  });

  it("never reaches Exotel without verified DLT identities, from a sender other than a Header, or for a category Exotel has no type for", async () => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    expect(await exotel.send(sendInput({ regulatory: null }))).toMatchObject({ type: "refused", failure: { code: "sender_registration_incomplete", retryability: "permanent" } });
    expect(await exotel.send(sendInput({ from: { kind: "e164", address: "+919800000000", providerResourceId: null } }))).toMatchObject({ type: "refused" });
    expect(await exotel.send(sendInput({ regulatory: { ...REGULATORY, category: "government" } }))).toMatchObject({ type: "refused", failure: { code: "provider_category_unsupported" } });
    expect(await exotel.send(sendInput({ body: "x".repeat(2001) }))).toMatchObject({ type: "refused", failure: { code: "message_body_invalid" } });
    expect(fake.log).toEqual([]);
  });

  it("maps each India DLT category to Exotel's SmsType, inside the provider layer", () => {
    expect(exotelSmsType("transactional")).toBe("transactional");
    expect(exotelSmsType("service_implicit")).toBe("transactional");
    expect(exotelSmsType("service_explicit")).toBe("transactional_opt_in");
    expect(exotelSmsType("promotional")).toBe("promotional");
    expect(exotelSmsType("government")).toBeNull();
  });

  it("uses the account's own cluster and never another's: Singapore is api.exotel.com; an unknown cluster sends nothing", async () => {
    const singapore = adapter();
    singapore.fake.smsSenderIds.add("ACALYS");
    await singapore.exotel.send(sendInput({ credentials: { ...credentials, region: "singapore" } }));
    expect(singapore.hosts).toEqual(["api.exotel.com"]);
    const unknown = adapter();
    const result = await unknown.exotel.send(sendInput({ credentials: { ...credentials, region: "frankfurt" as never } }));
    expect(result).toMatchObject({ type: "refused", failure: { code: "carrier_credentials_unavailable" } });
    expect(unknown.hosts).toEqual([]);
  });
});

describe("Exotel's answer to a send", () => {
  const cases: Array<[string, (fake: FakeExotel) => void, unknown]> = [
    ["bad credentials (401)", (fake) => { fake.nextSmsRefusal = { status: 401, code: 34010 }; }, { type: "refused", failure: { code: "carrier_credentials_rejected", category: "authentication", retryability: "permanent" } }],
    ["an account not enabled for India (403 40003)", (fake) => { fake.smsEnabled = false; }, { type: "refused", failure: { code: "carrier_account_sms_not_enabled", senderTransportAction: "account_sms_not_enabled" } }],
    ["insufficient balance (403 40001)", (fake) => { fake.nextSmsRefusal = { status: 403, code: 40001 }; }, { type: "refused", failure: { code: "carrier_account_unfunded", retryability: "permanent" } }],
    ["a Sender ID Exotel does not hold (400)", (fake) => { fake.smsSenderIds.clear(); }, { type: "refused", failure: { code: "carrier_refused", retryability: "permanent" } }],
    ["an invalid destination (400 40203)", (fake) => { fake.nextSmsRefusal = { status: 400, code: 40203 }; }, { type: "refused", failure: { code: "invalid_recipient", category: "invalid_destination" } }],
    ["From not matching SmsType (400 40206)", (fake) => { fake.nextSmsRefusal = { status: 400, code: 40206 }; }, { type: "refused", failure: { code: "dlt_category_mismatch", category: "registration", retryability: "permanent" } }],
    ["rate limited (429 40402)", (fake) => { fake.nextSmsRefusal = { status: 429, code: 40402 }; }, { type: "refused", failure: { code: "rate_limited", category: "rate_limit", retryability: "retryable" } }],
    ["throttled (503 40405), refused before acceptance", (fake) => { fake.nextSmsRefusal = { status: 503, code: 40405 }; }, { type: "refused", failure: { code: "rate_limited", retryability: "retryable" } }],
    ["a server error (500)", (fake) => { fake.nextSmsRefusal = { status: 500, code: 35000 }; }, { type: "outcome_unknown" }],
    ["a 503 without the throttle code", (fake) => { fake.nextSmsRefusal = { status: 503, code: null }; }, { type: "outcome_unknown" }],
    ["accepted, then the answer lost", (fake) => { fake.loseResponseOf.add(`POST /v1/Accounts/${SID}/Sms/send.json`); }, { type: "outcome_unknown" }],
    ["accepted, then the connection dropped", (fake) => { fake.dropConnectionOf.add(`POST /v1/Accounts/${SID}/Sms/send.json`); }, { type: "outcome_unknown" }],
  ];

  it.each(cases)("%s", async (_name, arrange, expected) => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    arrange(fake);
    expect(await exotel.send(sendInput())).toMatchObject(expected as object);
  });

  it("an accepted answer it cannot read is still 'it may have been sent'", async () => {
    const exotel = new ExotelSmsProviderAdapter();
    exotel.clients = (account) => new ExotelMessagingClient(account, { fetch: async () => new Response(JSON.stringify({ SMSMessage: { Status: "queued" } }), { status: 200 }) });
    expect(await exotel.send(sendInput())).toEqual({ type: "outcome_unknown" });
  });

  it("never retries a send itself: a lost answer is one request", async () => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    fake.loseResponseOf.add(`POST /v1/Accounts/${SID}/Sms/send.json`);
    await exotel.send(sendInput());
    expect(fake.log).toEqual([`POST /v1/Accounts/${SID}/Sms/send.json`]);
    expect(fake.smsSent).toHaveLength(1);
  });

  it("reads 4xx vs unknown from the HTTP status alone when Exotel gives no code", () => {
    expect(exotelSendFailure(400, null)).toMatchObject({ code: "carrier_refused", providerCode: "http_400" });
    expect(exotelSendFailure(408, null)).toBeNull();
    expect(exotelSendFailure(502, null)).toBeNull();
  });
});

describe("Exotel delivery states and DLT failures", () => {
  it.each([
    ["queued", 21010, "queued", undefined],
    ["sending", 21015, "queued", undefined],
    ["submitted", 21020, "sent", undefined],
    ["sent", 20005, "delivered", undefined],
    // Delivered to the operator is not delivered to the handset.
    ["sent", 20006, "sent", undefined],
    ["failed-dnd", 23005, "failed", "recipient_preference_blocked"],
    ["failed_dnd", null, "failed", "recipient_preference_blocked"],
    ["failed", 23020, "failed", "recipient_preference_blocked"],
    ["failed", 23010, "failed", "invalid_recipient"],
    ["failed", 23035, "undelivered", "recipient_unreachable"],
    ["failed", 23072, "failed", "sender_not_registered"],
    ["failed", 23070, "failed", "dlt_message_invalid"],
    ["failed", 23080, "failed", "dlt_sender_rejected"],
    ["failed", 23081, "failed", "dlt_entity_rejected"],
    ["failed", 23281, "failed", "dlt_entity_rejected"],
    ["failed", 23082, "failed", "dlt_template_rejected"],
    ["failed", 23181, "failed", "dlt_template_rejected"],
    ["failed", 23182, "failed", "dlt_template_rejected"],
    ["failed", 23183, "failed", "dlt_template_inactive"],
    ["failed", 23184, "failed", "dlt_template_blacklisted"],
    ["failed", 23185, "failed", "dlt_template_mismatch"],
    ["failed", 23186, "failed", "dlt_length_exceeded"],
    ["failed", 23083, "failed", "dlt_scrubbing_rejected"],
    ["failed", 23084, "failed", "dlt_consent_required"],
    ["failed", 99999, "failed", "delivery_failed"],
  ] as const)("%s / %s -> %s (%s)", (status, code, state, failure) => {
    const reading = exotelDeliveryReading(status, code);
    expect(reading.state).toBe(state);
    expect(reading.failure?.code).toBe(failure);
  });

  it("makes every DLT failure permanent: the same text would be refused again", () => {
    for (const code of [23070, 23080, 23081, 23281, 23082, 23181, 23182, 23183, 23184, 23185, 23186, 23083, 23084]) {
      expect(exotelDeliveryReading("failed", code).failure?.retryability, String(code)).toBe("permanent");
    }
  });

  it("marks only proven configuration mismatches (Sender ID, Entity ID) as transport action, never the template or a regulatory rejection", () => {
    expect(exotelDeliveryReading("failed", 23080).failure?.senderTransportAction).toBe("dlt_sender_rejected");
    expect(exotelDeliveryReading("failed", 23081).failure?.senderTransportAction).toBe("dlt_entity_rejected");
    expect(exotelDeliveryReading("failed", 23072).failure?.senderTransportAction).toBe("sender_id_rejected");
    for (const code of [23185, 23183, 23084, 23005]) expect(exotelDeliveryReading("failed", code).failure?.senderTransportAction, String(code)).toBeUndefined();
  });

  it("never reports a DND refusal as the recipient's opt-out", () => {
    expect(exotelDeliveryReading("failed-dnd", 23005).failure?.code).not.toBe("recipient_opted_out");
    expect(exotelDeliveryReading("failed", 23020).failure?.code).not.toBe("recipient_opted_out");
  });

  it("never lets a detail say more than its status", () => {
    expect(exotelDeliveryReading("queued", 20005).state).toBe("queued");
    expect(exotelDeliveryReading("mystery", null).state).toBe("unknown");
  });
});

describe("Exotel StatusCallback reports", () => {
  const params = (values: Record<string, string> = {}) => ({
    SmsSid: "0000abcd000000000000000000000000", To: "+919876543210", Status: "sent", DetailedStatus: "DELIVERED_TO_HANDSET",
    DetailedStatusCode: "20005", SmsUnits: "2", DateSent: "2026-10-21 10:30:02", ...values,
  });
  const request = (values: Record<string, string> = {}) => ({ canonicalUrl: CALLBACK, headers: {}, params: params(values), credentials });

  it("parses one normalized event: the SID, state, recipient and billed units", async () => {
    expect(await adapter().exotel.parseDeliveryWebhook(request())).toEqual([{
      provider: "exotel", providerMessageId: "0000abcd000000000000000000000000", state: "delivered", occurredAt: expect.any(Date),
      recipient: "+919876543210", providerUnits: 2,
    }]);
    expect(await adapter().exotel.parseDeliveryWebhook(request({ SmsSid: "../../etc" }))).toEqual([]);
    expect(await adapter().exotel.parseDeliveryWebhook(request({ Status: "<script>" }))).toEqual([]);
  });

  it("accepts a bounded Exotel form, and refuses one naming another account or oversized", async () => {
    const { exotel } = adapter();
    expect(await exotel.verifyDeliveryWebhook(request())).toEqual({ verified: true });
    expect(await exotel.verifyDeliveryWebhook(request({ AccountSid: SID }))).toEqual({ verified: true });
    expect(await exotel.verifyDeliveryWebhook(request({ AccountSid: "another" }))).toEqual({ verified: false });
    expect(await exotel.verifyDeliveryWebhook(request({ DetailedStatus: "x".repeat(257) }))).toEqual({ verified: false });
    expect(await exotel.verifyDeliveryWebhook({ ...request(), params: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`F${i}`, "x"])) })).toEqual({ verified: false });
    expect(await exotel.verifyDeliveryWebhook({ ...request(), params: undefined })).toEqual({ verified: false });
  });

  it("has no inbound SMS: nothing ever verifies as one, and nothing parses", async () => {
    const { exotel } = adapter();
    expect(await exotel.verifyInboundWebhook()).toEqual({ verified: false });
    expect(await exotel.parseInboundWebhook()).toEqual([]);
  });

  it("names a callback URL only with the message's token", () => {
    const endpoint = { id: "msep_1" } as never;
    expect(adapter().exotel.deliveryCallbackPath(endpoint, "smsm_1")).toBeNull();
    expect(adapter().exotel.deliveryCallbackPath(endpoint, "smsm_1", "tok")).toBe("/carrier/exotel/sms-status/msep_1/smsm_1/tok");
  });
});

describe("Exotel SMS Details (status lookup)", () => {
  it("reads Exotel's own record of a message, and nothing for one it does not have", async () => {
    const { exotel, fake } = adapter();
    fake.smsSenderIds.add("ACALYS");
    const sent = await exotel.send(sendInput());
    const sid = (sent as { providerMessageId: string }).providerMessageId;
    fake.settleSms(sid, "failed", 23185, "DLT_TEMPLATE_DOES_NOT_MATCH");
    expect(await exotel.fetchStatus({ credentials, providerMessageId: sid })).toMatchObject({
      providerMessageId: sid, state: "failed", failure: { code: "dlt_template_mismatch", retryability: "permanent" }, recipient: "+919876543210",
    });
    expect(await exotel.fetchStatus({ credentials, providerMessageId: "ffff0000000000000000000000000000" })).toBeNull();
    expect(await exotel.fetchStatus({ credentials, providerMessageId: "../x" })).toBeNull();
  });

  it("claims no price: Exotel's Price carries no currency", async () => {
    expect(await adapter().exotel.fetchPrice()).toEqual({ status: "unavailable" });
  });
});

describe("Exotel SMS capabilities", () => {
  it("India DLT Header: outbound with delivery reports, never inbound or two-way, proven only against a fake", () => {
    const capabilities = lookupSmsCapabilities(EXOTEL_SMS_CAPABILITIES, { provider: "exotel", country: "IN", senderClass: "dlt_header" });
    expect(capabilities).toMatchObject({
      implemented: true, certification: "fake_tested", outbound: true, inbound: false, twoWay: false, deliveryReceipts: true,
      mmsInbound: false, mmsOutbound: false, registrationType: "india_dlt", regulatoryParameters: "india_dlt", senderTransport: "verified_configuration",
    });
    expect(smsUsable(capabilities)).toBe(true);
  });

  it("claims nothing for any other sender class or country", () => {
    for (const [country, senderClass] of [["IN", "long_code"], ["IN", "alphanumeric"], ["US", "long_code"], ["US", "dlt_header"], [null, "dlt_header"]] as const) {
      const capabilities = lookupSmsCapabilities(EXOTEL_SMS_CAPABILITIES, { provider: "exotel", country, senderClass });
      expect(capabilities.implemented, `${country}/${senderClass}`).toBe(false);
      expect(capabilities.outbound || capabilities.inbound).toBe(false);
    }
  });

  it("the adapter answers from that table", () => {
    expect(new ExotelSmsProviderAdapter().getCapabilities({ provider: "exotel", country: "IN", senderClass: "dlt_header" }).twoWay).toBe(false);
    expect(new ExotelSmsProviderAdapter().deliveryAuthentication).toBe("message_token");
  });
});

describe("log redaction of capability URLs", () => {
  it("never logs an Exotel callback token, or any query string", () => {
    expect(loggableUrl("/carrier/exotel/sms-status/msep_1/smsm_1/SECRETTOKEN")).toBe("/carrier/exotel/sms-status/msep_1/smsm_1/[REDACTED]");
    expect(loggableUrl("/carrier/exotel/sms-status/msep_1/smsm_1/SECRETTOKEN?x=1")).toBe("/carrier/exotel/sms-status/msep_1/smsm_1/[REDACTED]");
    expect(loggableUrl("/dashboard/v1/messages?token=abc")).toBe("/dashboard/v1/messages");
    expect(JSON.stringify(serializeRequestForLog({ method: "POST", url: "/carrier/exotel/sms-status/msep_1/smsm_1/SECRETTOKEN" }))).not.toContain("SECRETTOKEN");
  });
});

describe("the architecture boundary (SMS phase 4B)", () => {
  // Read at test time, so a provider name creeping into the core or the India domain fails here.
  const read = async (path: string) => (await import("node:fs")).readFileSync(new URL(`../../src/modules/messaging/${path}`, import.meta.url), "utf8");
  // Exotel's own parameter names are case-sensitive (`DltEntityId`); the India domain's own
  // columns (`dlt_template_id`, `dltTemplateId`) are its registration facts, not Exotel's.
  const PROVIDER_NAME = /exotel/i;
  const PROVIDER_PARAMETERS = /\bDltEntityId\b|\bDltTemplateId\b|transactional_opt_in|\bSmsType\b/;

  it.each([
    "messaging.service.ts", "sms-delivery.service.ts", "sms-status-reconciliation.ts", "messaging-sender-transport.ts", "messaging-transport.service.ts",
    "messaging-ingress.service.ts", "sms-domain.ts", "sms-capabilities.ts", "sms-provider-adapter.ts", "message-templates.ts",
    "compliance/messaging-compliance.engine.ts", "compliance/messaging-compliance.service.ts", "compliance/messaging-consent.service.ts",
    "compliance/consent-ledger.ts", "compliance/jurisdiction-facts.ts", "compliance/jurisdiction-policy.ts",
    "compliance/policies/india-messaging-policy.ts", "compliance/policies/india-policy-sources.ts",
    "compliance/india/india-template.ts", "compliance/india/india-template-renderer.ts", "compliance/india/india-facts.gatherer.ts",
    "compliance/india/india-send-facts.ts",
  ])("%s names no provider and no provider parameter", async (path) => {
    const source = await read(path);
    expect(source).not.toMatch(PROVIDER_NAME);
    expect(source).not.toMatch(PROVIDER_PARAMETERS);
  });

  it("keeps the Exotel adapter out of compliance: it imports no policy, consent or registration code", async () => {
    for (const path of ["providers/exotel/exotel-sms-provider.adapter.ts", "providers/exotel/exotel-messaging.client.ts", "providers/exotel/exotel-sms-vocabulary.ts"]) {
      expect(await read(path), path).not.toMatch(/compliance\/|ConsentService|consent-ledger|evaluateOutbound|IndiaMessagingPolicy|india-/);
    }
  });

  it("adds no provider-specific consent store: the only consent tables are the provider-neutral ledger and its projection", async () => {
    const schema = (await import("node:fs")).readFileSync(new URL("../../src/common/db/schema.ts", import.meta.url), "utf8");
    const consentTables = [...schema.matchAll(/pgTable\("([a-z_]*consent[a-z_]*)"/g)].map((match) => match[1]).sort();
    expect(consentTables).toEqual(["india_consent_templates", "messaging_consent_events", "sms_recipient_consents"]);
  });
});
