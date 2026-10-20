import { describe, expect, it } from "vitest";
import { normalizeCarrierNumber } from "../../src/modules/telephony/providers/carrier-number-normalize.js";
import { trustedAdmission } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { telephonyProviderSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

describe("numbers from a carrier's SIP signalling", () => {
  it("reads India's national and international spellings as one E.164 number", () => {
    for (const raw of ["08047115777", "918047115777", "+918047115777", "8047115777", " 08047115777 "]) {
      expect(normalizeCarrierNumber(raw, "IN"), raw).toBe("+918047115777");
    }
    expect(normalizeCarrierNumber("09812345678", "IN")).toBe("+919812345678");
    expect(normalizeCarrierNumber("+14155550100", "IN")).toBe("+14155550100");
  });

  it("returns nothing for what only resembles a number", () => {
    for (const raw of [undefined, "", "anonymous", "trmum1f708622631", "1800", "+91-80-4711-5777", "0091987654321", "9".repeat(40)]) {
      expect(normalizeCarrierNumber(raw, "IN"), String(raw)).toBeNull();
    }
  });
});

describe("how address-trusted carriers are admitted", () => {
  it("admits Exotel trunk-first in India's numbering, and every other carrier by room token", () => {
    expect(trustedAdmission("carrier:exotel")).toBe("trunk_first");
    expect(telephonyProviderSpec("exotel")!.inboundSignalling).toMatchObject({
      admission: "trunk_first", numberingRegion: "IN", addresses: ["35.154.174.161", "98.130.5.99", "129.154.231.198"],
    });
    expect(trustedAdmission("carrier:vobiz")).toBe("room_token");
    expect(trustedAdmission("carrier:unknown")).toBe("room_token");
    expect(trustedAdmission("not-a-key")).toBe("room_token");
  });
});

describe("numbers from a customer's PBX, with no numbering region", () => {
  it("reads only international numbers, with or without the plus", () => {
    expect(normalizeCarrierNumber("+14155550100")).toBe("+14155550100");
    expect(normalizeCarrierNumber("14155550100")).toBe("+14155550100");
    expect(normalizeCarrierNumber("918047115777")).toBe("+918047115777");
    for (const raw of ["8000", "08047115777", "4155550100", "anonymous"]) {
      expect(normalizeCarrierNumber(raw), raw).toBeNull();
    }
  });

  it("admits a PBX trunk-first", () => {
    expect(trustedAdmission("pbx:telacct_01hzzzzzzzzzzzzzzzzzzzzzzz")).toBe("trunk_first");
  });
});
