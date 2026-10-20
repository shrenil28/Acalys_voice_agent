import { describe, expect, it } from "vitest";
import { smsKeyword } from "../../src/modules/messaging/sms-keywords.js";
import { twilioDeliveryState, twilioFailure } from "../../src/modules/messaging/providers/twilio/twilio-sms-vocabulary.js";
import { TwilioMessagingClient } from "../../src/modules/messaging/providers/twilio/twilio-messaging.client.js";
import {
  carrierNumberDesiredState, carrierNumberMismatches, carrierNumberRevision, carrierNumberSmsUrl,
} from "../../src/modules/telephony/carrier-number-spec.js";
import { SendSmsSchema } from "../../src/modules/messaging/messaging.schemas.js";

const SID = `SM${"a".repeat(32)}`;
const fetchAnswering = (status: number, body: unknown, seen: Array<{ url: string; init: RequestInit }> = []) =>
  (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as never;

describe("SMS keywords", () => {
  it("recognises the whole message only, case-insensitively, ignoring trailing punctuation", () => {
    for (const body of ["STOP", "stop", " Stop! ", "STOP ALL", "unsubscribe", "Quit.", "REVOKE", "opt out"]) {
      expect(smsKeyword(body)?.intent, body).toBe("opt_out");
    }
    for (const body of ["START", "yes", "Unstop"]) expect(smsKeyword(body)?.intent, body).toBe("opt_in");
    expect(smsKeyword("HELP")?.intent).toBe("help");
    for (const body of ["please don't stop calling", "stop it now", "", "STOPPED"]) expect(smsKeyword(body), body).toBeNull();
  });
});

describe("Twilio message vocabulary", () => {
  it("maps every Twilio status to a normalized state, and anything else to unknown", () => {
    expect(["accepted", "scheduled", "queued", "sending"].map(twilioDeliveryState)).toEqual(["queued", "queued", "queued", "queued"]);
    expect(twilioDeliveryState("sent")).toBe("sent");
    expect(twilioDeliveryState("read")).toBe("delivered");
    expect(twilioDeliveryState("canceled")).toBe("failed");
    expect(twilioDeliveryState("<script>")).toBe("unknown");
  });

  it("names Twilio error codes in Acalys' words, with a generic fallback, keeping Twilio's code as diagnostics", () => {
    expect(twilioFailure(21610, "send")).toEqual({
      code: "recipient_opted_out", category: "destination_refused", providerCode: "21610", retryability: "permanent",
    });
    expect(twilioFailure(30034, "delivery").code).toBe("sender_not_registered");
    expect(twilioFailure(30034, "delivery").category).toBe("registration");
    expect(twilioFailure(99999, "send").code).toBe("carrier_refused");
    expect(twilioFailure(null, "delivery")).toEqual({ code: "delivery_failed", category: "unknown", retryability: "permanent" });
    expect(twilioFailure(20429, "send", 429)).toMatchObject({ category: "rate_limit", retryability: "retryable" });
  });
});

describe("sending through Twilio", () => {
  it("posts the form with Basic auth and the StatusCallback, and reads the SID", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const adapter = new TwilioMessagingClient(`AC${"1".repeat(32)}`, "token", { fetch: fetchAnswering(201, { sid: SID, status: "queued" }, seen) });
    expect(await adapter.send({ to: "+14155550100", from: "+14155550001", body: "Hi", statusCallback: "https://acalys.example/cb" }))
      .toEqual({ kind: "accepted", sid: SID, status: "queued" });
    expect(seen[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/AC${"1".repeat(32)}/Messages.json`);
    expect((seen[0]!.init.headers as Record<string, string>).authorization)
      .toBe(`Basic ${Buffer.from(`AC${"1".repeat(32)}:token`).toString("base64")}`);
    expect(new URLSearchParams(String(seen[0]!.init.body)).get("StatusCallback")).toBe("https://acalys.example/cb");
  });

  it("separates refused (not sent, with Twilio's numeric code) from unknown (maybe sent)", async () => {
    const send = (status: number, body: unknown) => new TwilioMessagingClient("AC1", "t", { fetch: fetchAnswering(status, body) })
      .send({ to: "+14155550100", from: "+14155550001", body: "Hi", statusCallback: "https://x/cb" });
    expect(await send(400, { code: 21610, message: "Attempt to send to unsubscribed recipient +14155550100" }))
      .toEqual({ kind: "refused", httpStatus: 400, code: 21610 });
    expect(await send(429, { code: 20429 })).toEqual({ kind: "refused", httpStatus: 429, code: 20429 });
    expect(await send(400, "not json")).toEqual({ kind: "refused", httpStatus: 400, code: null });
    expect(await send(500, {})).toEqual({ kind: "unknown" });
    expect(await send(408, {})).toEqual({ kind: "unknown" });
    expect(await send(201, { sid: "not-a-sid" })).toEqual({ kind: "unknown" });
    const unreachable = await new TwilioMessagingClient("AC1", "t", { fetch: (async () => { throw new Error("down"); }) as never })
      .send({ to: "+14155550100", from: "+14155550001", body: "Hi", statusCallback: "https://x/cb" });
    expect(unreachable).toEqual({ kind: "unknown" });
  });
});

describe("the number's SMS route", () => {
  const base = "https://acalys.example";
  it("is part of the desired state only when SMS is on, and never part of the voice revision", () => {
    const voice = carrierNumberDesiredState({ publicBaseUrl: base, phoneNumberId: "pn_1" });
    const sms = carrierNumberDesiredState({ publicBaseUrl: base, phoneNumberId: "pn_1", smsEnabled: true });
    expect(voice.smsUrl).toBeUndefined();
    expect(sms.smsUrl).toBe(carrierNumberSmsUrl(base, "pn_1"));
    expect(carrierNumberRevision(sms)).toBe(carrierNumberRevision(voice));
  });

  it("is compared only when Acalys means to set it", () => {
    const voice = carrierNumberDesiredState({ publicBaseUrl: base, phoneNumberId: "pn_1" });
    const observed = { sid: "PN1", ...voice, smsUrl: "https://vendor.example/sms" };
    expect(carrierNumberMismatches(voice, observed)).toEqual([]);
    expect(carrierNumberMismatches({ ...voice, smsUrl: carrierNumberSmsUrl(base, "pn_1") }, observed)).toEqual(["sms_url"]);
  });
});

describe("the send request", () => {
  it("takes E.164, text up to 1600 characters, and never an emergency number", () => {
    expect(SendSmsSchema.safeParse({ phoneNumberId: "pn_1", to: "+14155550100", body: "Hi" }).success).toBe(true);
    for (const bad of [
      { phoneNumberId: "pn_1", to: "4155550100", body: "Hi" },
      { phoneNumberId: "pn_1", to: "+19115550100", body: "Hi" },
      { phoneNumberId: "pn_1", to: "+14155550100", body: "   " },
      { phoneNumberId: "pn_1", to: "+14155550100", body: "x".repeat(1601) },
      { phoneNumberId: "pn_1", to: "+14155550100", body: "Hi", mediaUrl: "https://x" },
    ]) expect(SendSmsSchema.safeParse(bad).success).toBe(false);
  });
});

describe("what a text cost", () => {
  it("reads Twilio's price string as micro-units, without floating point", async () => {
    const { twilioPriceMicros } = await import("../../src/modules/messaging/providers/twilio/twilio-messaging.client.js");
    expect(twilioPriceMicros("-0.00790")).toBe(7_900);
    expect(twilioPriceMicros("-0.0079")).toBe(7_900);
    expect(twilioPriceMicros("-0.0000005")).toBe(1);
    expect(twilioPriceMicros("-0.0000004")).toBe(0);
    expect(twilioPriceMicros("1.5")).toBe(1_500_000);
    for (const bad of ["", "abc", "-", "1e-3", "0.1.2"]) expect(twilioPriceMicros(bad), bad).toBeNull();
  });

  it("is pending until Twilio prices it, absent when Twilio does not have the message", async () => {
    const answer = (status: number, body: unknown) => new TwilioMessagingClient("AC1", "t", { fetch: fetchAnswering(status, body) }).price(SID);
    expect(await answer(200, { price: "-0.00790", price_unit: "USD", status: "delivered" })).toEqual({ kind: "priced", micros: 7_900, currency: "USD" });
    expect(await answer(200, { price: null, price_unit: "USD" })).toEqual({ kind: "pending" });
    expect(await answer(200, { price: "-0.0079", price_unit: "usd" })).toEqual({ kind: "pending" });
    expect(await answer(404, {})).toEqual({ kind: "absent" });
    expect(await answer(503, {})).toEqual({ kind: "pending" });
  });
});
