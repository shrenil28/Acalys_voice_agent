import { describe, expect, it, vi } from "vitest";
import {
  TwilioCallFactsAdapter, normalizeTwilioCall, twilioPriceMicros,
} from "../../src/modules/telephony/providers/twilio/twilio-call-facts.adapter.js";

const SID = `CA${"a".repeat(32)}`;

describe("Twilio call facts", () => {
  it("reads a Twilio charge exactly, as a positive amount in millionths", () => {
    expect(twilioPriceMicros("-0.01300")).toBe(13_000);
    expect(twilioPriceMicros("-1.5")).toBe(1_500_000);
    expect(twilioPriceMicros("-0.000001")).toBe(1);
    expect(twilioPriceMicros("0")).toBe(0);
    expect(twilioPriceMicros(-0.0085)).toBe(8_500);
    // Not a price this can record faithfully: unpriced, positive, too precise, or not a number.
    for (const value of [null, undefined, "", "0.013", "-0.0000001", "-1e-3", "abc", "-", "--1"]) {
      expect(twilioPriceMicros(value as never), String(value)).toBeNull();
    }
  });

  it("keeps closed vocabularies and drops what is outside them", () => {
    expect(normalizeTwilioCall({ status: "completed", duration: "42", price: "-0.0170", priceUnit: "usd", answeredBy: "human" }))
      .toEqual({
        kind: "found",
        record: { status: "completed", durationSeconds: 42, answeredBy: "human", price: { micros: 17_000, currency: "USD" } },
      });
    expect(normalizeTwilioCall({ status: "weird", duration: "4.2", price: "-0.01", priceUnit: "dollars", answeredBy: "robot" }))
      .toEqual({ kind: "found", record: { status: "other", durationSeconds: null, answeredBy: null, price: null } });
    // Not yet priced: Twilio publishes the price after the call.
    expect(normalizeTwilioCall({ status: "completed", duration: "9", price: null, priceUnit: "USD" }))
      .toMatchObject({ record: { price: null } });
  });

  it("asks only about well-formed Call SIDs, and maps failures to codes", async () => {
    const fetchCall = vi.fn(async () => ({ status: "completed", duration: "3" }));
    const adapter = new TwilioCallFactsAdapter(fetchCall);
    expect(await adapter.lookup("../Accounts")).toEqual({ kind: "not_found" });
    expect(fetchCall).not.toHaveBeenCalled();
    expect(await adapter.lookup(SID)).toMatchObject({ kind: "found", record: { status: "completed", durationSeconds: 3 } });

    const missing = new TwilioCallFactsAdapter(async () => { throw Object.assign(new Error("gone"), { status: 404 }); });
    expect(await missing.lookup(SID)).toEqual({ kind: "not_found" });
    const refused = new TwilioCallFactsAdapter(async () => { throw Object.assign(new Error("token AC123 refused"), { status: 401 }); });
    expect(await refused.lookup(SID)).toEqual({ kind: "unavailable", permanent: false });
    const down = new TwilioCallFactsAdapter(async () => { throw new Error("ECONNRESET"); });
    expect(await down.lookup(SID)).toEqual({ kind: "unavailable", permanent: false });
  });
});
