import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { Test } from "@nestjs/testing";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { ExotelSmsProviderAdapter } from "../../src/modules/messaging/providers/exotel/exotel-sms-provider.adapter.js";
import { TelnyxSmsProviderAdapter } from "../../src/modules/messaging/providers/telnyx/telnyx-sms-provider.adapter.js";
import { TwilioSmsProviderAdapter } from "../../src/modules/messaging/providers/twilio/twilio-sms-provider.adapter.js";
import type { TwilioMessagingClient } from "../../src/modules/messaging/providers/twilio/twilio-messaging.client.js";
import {
  e164Country, e164SenderClass, lookupSmsCapabilities, SMS_NOT_IMPLEMENTED, smsUsable, type SmsCapabilityEntry,
} from "../../src/modules/messaging/sms-capabilities.js";
import { SMS_ERROR } from "../../src/modules/messaging/sms-domain.js";
import { SmsProviderNotImplementedError, SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { SmsProvidersModule } from "../../src/modules/messaging/sms-providers.module.js";
import { TELEPHONY_PROVIDERS, telephonySupports } from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { FakeSmsProviderAdapter } from "../helpers/fake-sms-provider.js";

/**
 * SMS foundation phase 1: the provider contract, Twilio behind it, the capability engine, the
 * registry, and the boundary that keeps the core provider-neutral.
 */

const ACCOUNT_SID = "AC00000000000000000000000000000077";
const AUTH_TOKEN = "77777777777777777777777777777777";
const CREDENTIALS = { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN };
const URL = "https://acalys.example.com/carrier/twilio/sms/pn_1";
const SID = `SM${"a".repeat(32)}`;
const sign = (url: string, params: Record<string, string>, token = AUTH_TOKEN) =>
  createHmac("sha1", token).update(Buffer.from(twilioSignatureBase(url, params), "utf8")).digest("base64");

describe("the capability engine", () => {
  const yes = { ...SMS_NOT_IMPLEMENTED, implemented: true, outbound: true, evidence: "exact" };
  const star = { ...SMS_NOT_IMPLEMENTED, implemented: true, inbound: true, evidence: "star" };
  const table: SmsCapabilityEntry[] = [
    { country: "US", senderClasses: ["long_code"], capabilities: yes },
    { country: "*", senderClasses: ["long_code", "toll_free"], capabilities: star },
  ];

  it("prefers the exact country, falls back to `*`, and is not implemented when no row applies", () => {
    expect(lookupSmsCapabilities(table, { provider: "x", country: "US", senderClass: "long_code" })).toBe(yes);
    expect(lookupSmsCapabilities(table, { provider: "x", country: "GB", senderClass: "long_code" })).toBe(star);
    expect(lookupSmsCapabilities(table, { provider: "x", country: null, senderClass: "toll_free" })).toBe(star);
    expect(lookupSmsCapabilities(table, { provider: "x", country: "US", senderClass: "alphanumeric" })).toBe(SMS_NOT_IMPLEMENTED);
    expect(lookupSmsCapabilities([], { provider: "x", country: "US", senderClass: "long_code" })).toBe(SMS_NOT_IMPLEMENTED);
  });

  it("is usable only when implemented and able to do something", () => {
    expect(smsUsable(yes)).toBe(true);
    expect(smsUsable(SMS_NOT_IMPLEMENTED)).toBe(false);
    expect(smsUsable({ ...yes, outbound: false })).toBe(false);
    expect(smsUsable({ ...yes, implemented: false })).toBe(false);
  });

  it("derives sender class and country from the number alone", () => {
    for (const tollFree of ["+18005550100", "+18335550100", "+18885550100"]) expect(e164SenderClass(tollFree)).toBe("toll_free");
    expect(e164SenderClass("+14155550100")).toBe("long_code");
    expect(e164SenderClass("+18015550100")).toBe("long_code"); // 801 is Utah, not toll-free
    expect(e164Country("+14155550177")).toBe("US");
    expect(e164Country("+919876543210")).toBe("IN");
    expect(e164Country("+442071838750")).toBe("GB");
    expect(e164Country("not a number")).toBeNull();
  });
});

describe("Twilio's SMS capabilities", () => {
  const twilio = new TwilioSmsProviderAdapter();
  const at = (country: string | null, senderClass: Parameters<typeof twilio.getCapabilities>[0]["senderClass"]) =>
    twilio.getCapabilities({ provider: "twilio", country, senderClass });

  it("keeps what worked before phase 1: US long codes and toll-free, two-way, proven against a fake", () => {
    expect(at("US", "long_code")).toMatchObject({ implemented: true, inbound: true, outbound: true, deliveryReceipts: true, registrationType: "a2p_10dlc", certification: "fake_tested" });
    expect(at("US", "toll_free")).toMatchObject({ implemented: true, registrationType: "toll_free_verification" });
    // Any other country's long code keeps working as it did, with no registration claimed.
    expect(at("GB", "long_code")).toMatchObject({ implemented: true, registrationType: "unknown" });
  });

  it("claims nothing it does not do: no MMS, no short codes, no Indian senders, no live certification", () => {
    for (const country of ["US", "GB", null]) {
      expect(at(country, "long_code")).toMatchObject({ mmsInbound: false, mmsOutbound: false });
      expect(at(country, "long_code").certification).not.toBe("live_verified");
    }
    expect(smsUsable(at("US", "short_code"))).toBe(false);
    for (const senderClass of ["alphanumeric", "dlt_header", "long_code"] as const) {
      expect(at("IN", senderClass)).toMatchObject({ implemented: false, registrationType: "india_dlt" });
    }
    expect(smsUsable(at("GB", "alphanumeric"))).toBe(false);
    expect(smsUsable(at("US", "unknown"))).toBe(false);
  });
});

describe("the SMS provider registry", () => {
  it("in production holds Twilio, Telnyx and Exotel (SMS phase 4B), and nothing else", async () => {
    const module = await Test.createTestingModule({ imports: [SmsProvidersModule] }).compile();
    const registry = module.get(SmsProviderRegistry);
    expect(registry.list().map((adapter) => adapter.provider)).toEqual(["twilio", "telnyx", "exotel"]);
    expect(registry.get("twilio")).toBe(module.get(TwilioSmsProviderAdapter));
    expect(registry.get("telnyx")).toBe(module.get(TelnyxSmsProviderAdapter));
    expect(registry.get("exotel")).toBe(module.get(ExotelSmsProviderAdapter));
    await module.close();
  });

  it("refuses an unregistered provider with a typed error, and gives it no capabilities", () => {
    const registry = new SmsProviderRegistry([new TwilioSmsProviderAdapter()]);
    expect(registry.has("vonage")).toBe(false);
    let error: unknown;
    try { registry.get("vonage"); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(SmsProviderNotImplementedError);
    expect((error as SmsProviderNotImplementedError).code).toBe(SMS_ERROR.providerNotImplemented);
    expect((error as SmsProviderNotImplementedError).code).toBe("SMS_PROVIDER_NOT_IMPLEMENTED");
    expect(registry.capabilities({ provider: "vonage", country: "US", senderClass: "long_code" })).toBe(SMS_NOT_IMPLEMENTED);
  });

  it("never lets a second adapter replace a registered one", () => {
    const registry = new SmsProviderRegistry([new TwilioSmsProviderAdapter()]);
    expect(() => registry.register(new TwilioSmsProviderAdapter())).toThrow(/already registered/);
    registry.register(new FakeSmsProviderAdapter());
    expect(() => registry.register(new FakeSmsProviderAdapter())).toThrow(/already registered/);
  });

  it("agrees with the telephony catalogue's `sms` flag for every provider", () => {
    const registry = new SmsProviderRegistry([new TwilioSmsProviderAdapter(), new TelnyxSmsProviderAdapter()]);
    for (const spec of TELEPHONY_PROVIDERS) {
      expect(telephonySupports(spec.key, "sms"), spec.key).toBe(registry.has(spec.key));
    }
  });
});

describe("Twilio behind the SMS provider contract", () => {
  const adapter = new TwilioSmsProviderAdapter();
  const inboundParams = { MessageSid: SID, AccountSid: ACCOUNT_SID, From: "+14155559001", To: "+14155550177", Body: "STOP" };

  it("verifies Twilio's signature over the configured URL, and that the signer is the endpoint's account", async () => {
    const verify = (params: Record<string, string>, signature: string, credentials: unknown = CREDENTIALS) =>
      adapter.verifyInboundWebhook({ canonicalUrl: URL, headers: { "x-twilio-signature": signature }, params, credentials: credentials as never });
    expect(await verify(inboundParams, sign(URL, inboundParams))).toEqual({ verified: true });
    // Tampered body, another URL, another token, no signature, no credentials.
    expect((await verify({ ...inboundParams, Body: "START" }, sign(URL, inboundParams))).verified).toBe(false);
    expect((await verify(inboundParams, sign(`${URL}x`, inboundParams))).verified).toBe(false);
    expect((await verify(inboundParams, sign(URL, inboundParams, "8".repeat(32)))).verified).toBe(false);
    expect((await verify(inboundParams, "")).verified).toBe(false);
    expect((await verify(inboundParams, sign(URL, inboundParams), null)).verified).toBe(false);
    // A valid signature from another account proves that account, not this endpoint.
    const other = { ...inboundParams, AccountSid: `AC${"1".repeat(32)}` };
    expect((await verify(other, sign(URL, other))).verified).toBe(false);
    // Delivery reports are verified the same way.
    expect(await adapter.verifyDeliveryWebhook!({
      canonicalUrl: URL, headers: { "x-twilio-signature": sign(URL, inboundParams) }, params: inboundParams, credentials: CREDENTIALS as never,
    })).toEqual({ verified: true });
  });

  it("normalizes an inbound text, and records media as metadata only", async () => {
    const [sms] = await adapter.parseInboundWebhook({ canonicalUrl: URL, headers: {}, params: {
      ...inboundParams, NumMedia: "2", MediaUrl0: "https://api.twilio.com/m/0", MediaContentType0: "image/jpeg", MediaContentType1: "image/png",
    } });
    expect(sms).toMatchObject({
      channel: "sms", provider: "twilio", providerAccountId: ACCOUNT_SID, providerMessageId: SID,
      from: "+14155559001", to: "+14155550177", text: "STOP",
      media: [{ url: "https://api.twilio.com/m/0", contentType: "image/jpeg" }, { contentType: "image/png" }],
    });
  });

  it("drops what it cannot attribute: a malformed SID, a short-code or alphanumeric sender", async () => {
    const parse = (params: Record<string, string>) => adapter.parseInboundWebhook({ canonicalUrl: URL, headers: {}, params });
    expect(await parse({ ...inboundParams, MessageSid: "SMnot-a-sid" })).toEqual([]);
    expect(await parse({ ...inboundParams, From: "12345" })).toEqual([]);
    expect(await parse({ ...inboundParams, From: "ACALYS" })).toEqual([]);
    // More media than Twilio delivers is never more than ten.
    const many = await parse({ ...inboundParams, NumMedia: "99", ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`MediaContentType${i}`, "image/png"])) });
    expect(many[0]!.media).toHaveLength(10);
  });

  it("normalizes delivery reports, keeping Twilio's error number as opaque diagnostics", async () => {
    const parse = (params: Record<string, string>) => adapter.parseDeliveryWebhook({ canonicalUrl: URL, headers: {}, params: { MessageSid: SID, AccountSid: ACCOUNT_SID, ...params } });
    expect((await parse({ MessageStatus: "delivered" }))[0]).toMatchObject({ provider: "twilio", providerMessageId: SID, state: "delivered" });
    expect((await parse({ MessageStatus: "delivered" }))[0]!.failure).toBeUndefined();
    expect((await parse({ SmsStatus: "sent" }))[0]!.state).toBe("sent");
    expect((await parse({ MessageStatus: "something-new" }))[0]!.state).toBe("unknown");
    expect((await parse({ MessageStatus: "undelivered", ErrorCode: "21610" }))[0]!.failure).toEqual({
      code: "recipient_opted_out", category: "destination_refused", providerCode: "21610", retryability: "permanent",
    });
    expect((await parse({ MessageStatus: "failed" }))[0]!.failure).toMatchObject({ code: "delivery_failed" });
    expect((await parse({ MessageStatus: "failed", ErrorCode: "nope" }))[0]!.failure).not.toHaveProperty("providerCode");
    expect(await adapter.parseDeliveryWebhook({ canonicalUrl: URL, headers: {}, params: { MessageSid: "bad", MessageStatus: "delivered" } })).toEqual([]);
  });

  it("maps every send outcome without retrying, and refuses to send without usable credentials", async () => {
    const sends: unknown[] = [];
    const answers: Array<Awaited<ReturnType<TwilioMessagingClient["send"]>>> = [
      { kind: "accepted", sid: SID, status: "queued" },
      { kind: "refused", httpStatus: 400, code: 21610 },
      { kind: "refused", httpStatus: 429, code: null },
      { kind: "unknown" },
    ];
    const local = new TwilioSmsProviderAdapter();
    local.clients = () => ({
      send: async (input) => { sends.push(input); return answers.shift()!; },
      price: async () => ({ kind: "pending" }),
    });
    const input = {
      credentials: CREDENTIALS as never, from: { kind: "e164" as const, address: "+14155550177", providerResourceId: null },
      to: "+14155559001", body: "Hi", statusCallbackUrl: "https://acalys.example.com/carrier/twilio/sms-status/pn_1/smsm_1",
    };
    expect(await local.send(input)).toEqual({ type: "accepted", providerMessageId: SID, state: "queued" });
    expect(sends[0]).toEqual({ to: "+14155559001", from: "+14155550177", body: "Hi", statusCallback: input.statusCallbackUrl });
    expect(await local.send(input)).toEqual({ type: "refused", failure: { code: "recipient_opted_out", category: "destination_refused", providerCode: "21610", retryability: "permanent" } });
    expect(await local.send(input)).toEqual({ type: "refused", failure: { code: "carrier_refused", category: "rate_limit", retryability: "retryable" } });
    expect(await local.send(input)).toEqual({ type: "outcome_unknown" });
    expect(sends).toHaveLength(4);
    expect(await local.send({ ...input, credentials: null })).toMatchObject({ type: "refused", failure: { code: "carrier_credentials_unavailable" } });
    expect(await local.send({ ...input, credentials: { apiKey: "x" } as never })).toMatchObject({ type: "refused" });
    expect(sends).toHaveLength(4);
  });

  it("maps prices: known, not yet, and never", async () => {
    const local = new TwilioSmsProviderAdapter();
    const outcomes: Array<Awaited<ReturnType<TwilioMessagingClient["price"]>>> = [
      { kind: "priced", micros: 7_900, currency: "USD" }, { kind: "pending" }, { kind: "absent" },
    ];
    local.clients = () => ({ send: async () => ({ kind: "unknown" }), price: async () => outcomes.shift()! });
    const input = { credentials: CREDENTIALS as never, providerMessageId: SID };
    expect(await local.fetchPrice(input)).toEqual({ status: "known", amountMicros: 7_900, currency: "USD" });
    expect(await local.fetchPrice(input)).toEqual({ status: "pending" });
    expect(await local.fetchPrice(input)).toEqual({ status: "unavailable" });
    expect(await local.fetchPrice({ ...input, credentials: null })).toEqual({ status: "pending" });
  });

  it("keeps the delivery-report route messages in flight already name", () => {
    const endpoint = { id: "msep_1", orgId: "org_1", kind: "e164" as const, address: "+14155550177", country: null, provider: "twilio",
      providerAccountId: null, providerResourceId: null, phoneNumberId: "pn_1", senderClass: "long_code" as const, active: true };
    expect(adapter.deliveryCallbackPath(endpoint, "smsm_1")).toBe("/carrier/twilio/sms-status/pn_1/smsm_1");
    expect(adapter.deliveryCallbackPath({ ...endpoint, phoneNumberId: null }, "smsm_1")).toBeNull();
  });
});

describe("the provider-neutral boundary", () => {
  const root = join(import.meta.dirname, "../../src");
  const messaging = join(root, "modules/messaging");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
  // Every module specifier: `from "x"`, a bare `import "x"`, `import("x")` and `require("x")`.
  const specifiers = (source: string) =>
    [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g)].map((match) => match[1]!);
  // The composition roots wire adapters in; everything else in messaging is the core.
  const WIRING = new Set(["messaging.module.ts", "sms-providers.module.ts", "compliance-providers.module.ts"]);
  const core = files(messaging).filter((path) => !relative(messaging, path).startsWith("providers/") && !WIRING.has(relative(messaging, path)));

  it("the messaging core imports no provider and speaks no provider's protocol", () => {
    expect(core.length).toBeGreaterThan(8);
    for (const path of core) {
      const source = readFileSync(path, "utf8");
      const imports = specifiers(source);
      for (const specifier of imports) {
        expect(specifier, relative(root, path)).not.toMatch(/providers\/(twilio|vonage|telnyx|plivo)|twilio/i);
      }
      // Protocol words that only an adapter may know.
      expect(source, relative(root, path)).not.toMatch(/MessageSid|SmsSid|AccountSid|x-twilio-signature|\b21610\b|provider === "twilio"/);
      expect(source, relative(root, path)).not.toMatch(/telnyx-signature-ed25519|telnyx-timestamp|messaging_profile_id|autoresponse_type|\b40300\b|campaignBuilder|provider === ["']telnyx["']/);
    }
  });

  it("no core file names Telnyx at all: the second provider arrived without a branch", () => {
    const named = core.filter((path) => !relative(messaging, path).startsWith("compliance/policies/us-policy-sources"))
      .filter((path) => /telnyx/i.test(readFileSync(path, "utf8")));
    expect(named.map((path) => relative(root, path))).toEqual([]);
  });

  it("there is no per-provider messaging service, consent store, engine or policy", () => {
    for (const path of files(root)) {
      expect(readFileSync(path, "utf8"), relative(root, path))
        .not.toMatch(/class (Telnyx|Twilio)(Messaging|Consent|Sms)Service\b|class (Telnyx|Twilio)(Compliance)?Engine\b|class (Telnyx|Twilio)UsPolicy\b/);
    }
    // One consent ledger for every provider: no table names a provider.
    const migrations = join(root, "../migrations");
    for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql") && file >= "0146")) {
      expect(readFileSync(join(migrations, name), "utf8"), name).not.toMatch(/CREATE TABLE\s+\w*(telnyx|twilio)\w*/i);
    }
  });

  it("the dashboard never branches on a provider's name for messaging", () => {
    const frontend = join(root, "../../frontend/src");
    const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(path) ? [path] : [];
    });
    // The messaging screens; a provider account's credential form legitimately differs by provider.
    const messagingUi = sources(frontend).filter((path) => /messag|sms/i.test(relative(frontend, path)));
    expect(messagingUi.length).toBeGreaterThan(3);
    for (const path of messagingUi) {
      expect(readFileSync(path, "utf8"), relative(frontend, path)).not.toMatch(/(provider|providerKey)\s*[!=]==?\s*["'](telnyx|twilio)["']|["'](telnyx|twilio)["']\s*[!=]==?\s*(provider|providerKey)/);
    }
  });

  it("a provider's adapter never reaches into another provider", () => {
    for (const [own, dir] of [["twilio", "providers/twilio"], ["telnyx", "providers/telnyx"]] as const) {
      for (const path of files(join(messaging, dir))) {
        const imports = specifiers(readFileSync(path, "utf8"));
        // The shared HTTP client under telephony/providers/http is infrastructure, not a provider;
        // a provider's own telephony code (its credentials, its API client) is its own.
        const foreign = new RegExp(`providers\\/(?!${own}\\/|http\\/)[a-z]+\\/`);
        for (const specifier of imports) expect(specifier, relative(root, path)).not.toMatch(foreign);
      }
    }
  });

  it("the test-only fake provider is never part of the application", () => {
    for (const path of files(root)) {
      expect(readFileSync(path, "utf8"), relative(root, path)).not.toMatch(/FakeSmsProvider|fake-sms-provider|fakesms/);
    }
  });
});
