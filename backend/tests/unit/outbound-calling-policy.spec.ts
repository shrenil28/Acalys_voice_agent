import { describe, expect, it } from "vitest";
import {
  BLOCKED_DESTINATION_PREFIXES,
  destinationRefusal,
} from "../../src/modules/telephony/outbound/outbound-calling-policy.js";

describe("outbound destination policy", () => {
  it("allows only E.164 numbers in an allowed country, never a blocked range", () => {
    expect(destinationRefusal("+14155550100", ["1"])).toBeNull();
    expect(destinationRefusal("+447700900123", ["1"])).toBe("country_not_allowed");
    expect(destinationRefusal("+447700900123", ["1", "44"])).toBeNull();
    expect(destinationRefusal("4155550100", ["1"])).toBe("not_e164");
    expect(destinationRefusal("+1415555", ["1"])).toBeNull();
    expect(destinationRefusal("sip:someone", ["1"])).toBe("not_e164");
    // Blocked regardless of the allowlist, even when the operator allowed the country code.
    expect(destinationRefusal("+19005550100", ["1"])).toBe("blocked_range");
    expect(destinationRefusal("+97912345678", ["979"])).toBe("blocked_range");
    expect(destinationRefusal("+881612345678", ["881"])).toBe("blocked_range");
  });

  it("lists only E.164 prefixes", () => {
    for (const prefix of BLOCKED_DESTINATION_PREFIXES) expect(prefix).toMatch(/^\+[1-9][0-9]{1,4}$/);
  });
});
