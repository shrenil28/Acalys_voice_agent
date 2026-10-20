import { describe, expect, it } from "vitest";
import {
  EMERGENCY_CODES_BY_COUNTRY, UNIVERSAL_EMERGENCY_CODES, isEmergencyNumber, isEmergencySipUri,
} from "../../src/modules/telephony/emergency-numbers.js";
import { destinationRefusal } from "../../src/modules/telephony/outbound/outbound-calling-policy.js";
import { resolveTransferDestination, type StoredTransferDestination } from "../../src/modules/telephony/transfer/transfer-destination.js";
import { CallCustomerSchema } from "../../src/modules/calls/call.schemas.js";
import { ToolDestinationInputSchema, ToolDestinationWriteSchema } from "../../src/modules/tools/tool.schemas.js";

const destination = (overrides: Partial<StoredTransferDestination>): StoredTransferDestination => ({
  kind: "phone", phoneNumber: "+14155550100", enforceE164: true, extension: "", callerId: "", sipUri: "",
  messageToCustomer: "", description: "",
  transferPlan: { mode: "blind-transfer", sipVerb: "refer", fallbackMessage: "", endCallIfTransferFails: false },
  ...overrides,
});

describe("emergency numbers", () => {
  it("refuses universal and national codes, in every way they are written", () => {
    for (const raw of ["911", "112", "999", "000", "+911", "+112", "+1911", "+1 911", "+1933", "+91112", "+91100",
      "+91108", "+44999", "+44 999", "0044999", "011 44 999", "+33 15", "+49110", "+61000", "+81119"]) {
      expect(isEmergencyNumber(raw), raw).toBe(true);
    }
  });

  it("refuses NANP N11 911 and 933 as area codes, which no real number has", () => {
    expect(isEmergencyNumber("+19115550100")).toBe(true);
    expect(isEmergencyNumber("+19335550100")).toBe(true);
  });

  it("never refuses a real subscriber number that merely starts like a code", () => {
    for (const real of ["+911123456789", "+33155555555", "+441123456789", "+4911012345678", "+14155550100",
      "+61000000000", "+919999999999", "+447911123456", "+12125550199"]) {
      expect(isEmergencyNumber(real), real).toBe(false);
    }
  });

  it("allows a bare national code, because without a country it is an ordinary PBX extension", () => {
    for (const extension of ["100", "101", "102", "15", "110", "119", "1091"]) {
      expect(isEmergencyNumber(extension), extension).toBe(false);
      expect(isEmergencySipUri(`sip:${extension}@pbx.example.com`), extension).toBe(false);
    }
  });

  it("refuses an emergency number in a SIP user part, however it is encoded", () => {
    for (const uri of ["sip:911@pbx.example.com", "sips:112@pbx.example.com", "sip:%2B91112@pbx.example.com",
      "sip:+44999@carrier.example.com", "sip:911;phone-context=example.com@pbx.example.com", "SIP:999@pbx.example.com"]) {
      expect(isEmergencySipUri(uri), uri).toBe(true);
    }
    expect(isEmergencySipUri("sip:%E0%A4@pbx.example.com")).toBe(false);
    expect(isEmergencySipUri("sip:support@pbx.example.com")).toBe(false);
  });

  it("has a table every entry of which is far shorter than a real number", () => {
    for (const [country, codes] of Object.entries(EMERGENCY_CODES_BY_COUNTRY)) {
      expect(country).toMatch(/^[1-9][0-9]{0,2}$/);
      for (const code of codes) {
        expect(code).toMatch(/^[0-9]{2,5}$/);
        // E.164 subscriber numbers are at least 8 digits with the country code in every country
        // listed; an exact match this short can never be one.
        expect(`${country}${code}`.length, `${country}${code}`).toBeLessThanOrEqual(8);
      }
    }
    expect(UNIVERSAL_EMERGENCY_CODES).toEqual(["112", "911", "999", "000"]);
  });

  it("is the first refusal of the outbound policy, ahead of the shape check", () => {
    expect(destinationRefusal("+91112", ["91"])).toBe("emergency_number");
    expect(destinationRefusal("+19115550100", ["1"])).toBe("emergency_number");
    expect(destinationRefusal("+14155550100", ["1"])).toBeNull();
  });

  it("is refused for a transfer destination, by phone and by SIP", () => {
    expect(resolveTransferDestination(destination({ phoneNumber: "911", enforceE164: false }), 0)).toBe("transfer_destination_emergency");
    expect(resolveTransferDestination(destination({ kind: "sip", sipUri: "sip:112@pbx.example.com" }), 0)).toBe("transfer_destination_emergency");
    expect(typeof resolveTransferDestination(destination({ kind: "sip", sipUri: "sip:101@pbx.example.com" }), 0)).toBe("object");
  });

  it("is refused when a Call or a Tool is saved, with words a customer can act on", () => {
    const call = CallCustomerSchema.safeParse({ number: "112", numberE164CheckEnabled: false });
    expect(call.success).toBe(false);
    expect(JSON.stringify(call.error?.issues)).toContain("not an emergency-calling service");
    expect(CallCustomerSchema.safeParse({ number: "+14155550100" }).success).toBe(true);

    const stored = {
      id: "dest_1", kind: "sip", phoneNumber: "", enforceE164: true, extension: "", callerId: "",
      sipUri: "sip:911@pbx.example.com", messageToCustomer: "", description: "",
      transferPlan: { mode: "blind-transfer", sipVerb: "refer", fallbackMessage: "", endCallIfTransferFails: false },
    };
    const tool = ToolDestinationWriteSchema.safeParse(stored);
    expect(tool.success).toBe(false);
    expect(tool.error?.issues[0]?.path).toEqual(["sipUri"]);
    // A Tool saved before the rule still reads, so its owner can open and fix it.
    expect(ToolDestinationInputSchema.safeParse(stored).success).toBe(true);
  });
});
