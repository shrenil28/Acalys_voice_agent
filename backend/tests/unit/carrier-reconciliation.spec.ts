import { describe, expect, it, vi } from "vitest";
import { classifyCall } from "../../src/modules/telephony/carrier-reconciliation.service.js";
import {
  TwilioUsageAdapter, decimalMicros, normalizeTwilioUsage,
} from "../../src/modules/telephony/providers/twilio/twilio-usage.adapter.js";

const base = { hasFacts: true, acalysDurationMs: 60_000, carrierDurationSeconds: 60, carrierFinalStatus: "completed", costState: "priced" };

describe("per-call carrier reconciliation", () => {
  it("matches durations within the larger of 5 seconds and 5%", () => {
    expect(classifyCall(base)).toBe("matched");
    expect(classifyCall({ ...base, acalysDurationMs: 55_000 })).toBe("matched");
    expect(classifyCall({ ...base, acalysDurationMs: 54_000 })).toBe("duration_drift");
    // Long calls get proportional room: 5% of 600 s is 30 s.
    expect(classifyCall({ ...base, carrierDurationSeconds: 600, acalysDurationMs: 575_000 })).toBe("matched");
    expect(classifyCall({ ...base, carrierDurationSeconds: 600, acalysDurationMs: 560_000 })).toBe("duration_drift");
  });

  it("names every other state rather than calling it a match", () => {
    expect(classifyCall({ ...base, hasFacts: false })).toBe("no_carrier_facts");
    expect(classifyCall({ ...base, carrierFinalStatus: "busy", carrierDurationSeconds: 0 })).toBe("not_connected");
    expect(classifyCall({ ...base, carrierFinalStatus: null, carrierDurationSeconds: null, costState: "pending" })).toBe("carrier_pending");
    expect(classifyCall({ ...base, carrierFinalStatus: null, carrierDurationSeconds: null, costState: "unavailable" })).toBe("carrier_unavailable");
    expect(classifyCall({ ...base, acalysDurationMs: null })).toBe("acalys_duration_missing");
  });
});

describe("Twilio usage records", () => {
  it("sums exact amounts in one currency, and ignores what it cannot read", () => {
    expect(decimalMicros("12.345")).toBe(12_345_000);
    expect(decimalMicros("-0.5")).toBe(500_000);
    expect(decimalMicros("1e3")).toBeNull();
    expect(normalizeTwilioUsage("calls", [
      { price: "10.50", priceUnit: "usd", count: "3", usage: "21", usageUnit: "minutes" },
      { price: "0.25", priceUnit: "USD", count: "1", usage: "2", usageUnit: "minutes" },
      { price: "9.99", priceUnit: "EUR", count: "x", usage: "60", usageUnit: "seconds" },
    ])).toEqual({ category: "calls", priceMicros: 10_750_000, currency: "USD", count: 4, usageMinutes: 23 });
    expect(normalizeTwilioUsage("calls", [])).toEqual({ category: "calls", priceMicros: null, currency: null, count: null, usageMinutes: null });
  });

  it("asks only for well-formed days and categories, and fails closed", async () => {
    const fetchRecords = vi.fn(async () => [{ price: "1", priceUnit: "USD", count: "1" }]);
    const adapter = new TwilioUsageAdapter(fetchRecords);
    expect(await adapter.totals({ firstDay: "2026-09-01", lastDay: "bad", categories: ["calls"] })).toEqual({ kind: "unavailable" });
    expect(fetchRecords).not.toHaveBeenCalled();
    const found = await adapter.totals({ firstDay: "2026-09-01", lastDay: "2026-09-30", categories: ["calls", "../x"] });
    expect(found).toMatchObject({ kind: "found", totals: [{ category: "calls", priceMicros: 1_000_000 }] });
    expect(fetchRecords).toHaveBeenCalledWith({
      category: "calls", startDate: new Date("2026-09-01T00:00:00Z"), endDate: new Date("2026-09-30T00:00:00Z"),
    });
    const failing = new TwilioUsageAdapter(async () => { throw new Error("401 token AC1"); });
    expect(await failing.totals({ firstDay: "2026-09-01", lastDay: "2026-09-30", categories: ["calls"] })).toEqual({ kind: "unavailable" });
  });
});
