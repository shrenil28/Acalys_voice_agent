import { describe, expect, it } from "vitest";
import {
  CARRIER_WEBHOOK_MAX_BODY_BYTES, CARRIER_WEBHOOK_MAX_PARAMETERS, parseCarrierForm,
} from "../../src/modules/calls/inbound/carrier-webhook-body.js";

const raw = (text: string) => Buffer.from(text, "latin1");

describe("strict carrier form parsing", () => {
  it("reads exactly what a carrier form-encodes", () => {
    expect(parseCarrierForm(raw("CallSid=CA1&To=%2B14155550100&CallerName=Ada+Lovelace&Empty=&Flag")))
      .toEqual({ CallSid: "CA1", To: "+14155550100", CallerName: "Ada Lovelace", Empty: "", Flag: "" });
    expect(parseCarrierForm(raw(""))).toEqual({});
  });

  it("refuses a body with more than one reading rather than choosing one to verify", () => {
    expect(parseCarrierForm(raw("CallStatus=completed&CallStatus=no-answer"))).toBeNull();
    expect(parseCarrierForm(raw("A=%E0%A4%A"))).toBeNull();
    expect(parseCarrierForm(raw("=value"))).toBeNull();
    expect(parseCarrierForm(Buffer.from("A=café", "utf8"))).toBeNull();
    expect(parseCarrierForm(Buffer.from([0x41, 0x3d, 0xff]))).toBeNull();
  });

  it("never lets a parameter name reach an object prototype", () => {
    const parsed = parseCarrierForm(raw("__proto__=x&constructor=y"))!;
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.keys(parsed).sort()).toEqual(["__proto__", "constructor"]);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("bounds the work a hostile body can cause", () => {
    expect(parseCarrierForm(undefined)).toBeNull();
    expect(parseCarrierForm(raw(`A=${"a".repeat(CARRIER_WEBHOOK_MAX_BODY_BYTES)}`))).toBeNull();
    const many = Array.from({ length: CARRIER_WEBHOOK_MAX_PARAMETERS + 1 }, (_, index) => `K${index}=v`).join("&");
    expect(parseCarrierForm(raw(many))).toBeNull();
  });
});
