import { describe, expect, it } from "vitest";
import { readPredialDecision } from "../../src/modules/campaigns/campaign-predial.client.js";
import { isForbiddenLiteralHost, isPublicHttpsUrl } from "../../src/common/security/outbound-http.js";

/**
 * Pre-dial decides whether a real telephone rings. The asymmetry drives every rule here:
 * wrongly skipping a contact is a call that does not happen, while wrongly dialing one is a
 * call to somebody the customer's own system just said not to call.
 *
 * So the only accepted answer is an exact one, and everything else -- including things that
 * look like agreement -- is a refusal to dial.
 */
describe("reading a pre-dial decision", () => {
  it("accepts exactly true and exactly false", () => {
    expect(readPredialDecision('{"eligible":true}')).toEqual({ decision: "eligible" });
    expect(readPredialDecision('{"eligible":false}')).toEqual({ decision: "ineligible" });
  });

  it("ignores other fields alongside a valid decision", () => {
    expect(readPredialDecision('{"eligible":true,"reason":"on the list","score":0.9}'))
      .toEqual({ decision: "eligible" });
  });

  it("refuses a missing eligible", () => {
    expect(readPredialDecision("{}")).toEqual({ decision: "failed", code: "missing_eligible" });
    expect(readPredialDecision('{"allowed":true}')).toEqual({ decision: "failed", code: "missing_eligible" });
  });

  it("refuses a truthy value that is not a boolean", () => {
    // The string "true" is the dangerous one: it is truthy in JavaScript, so a loose check
    // would dial. JSON has a boolean type, and a server that means yes can say true.
    for (const body of ['{"eligible":"true"}', '{"eligible":1}', '{"eligible":"yes"}', '{"eligible":[true]}', '{"eligible":{}}']) {
      expect(readPredialDecision(body), body).toEqual({ decision: "failed", code: "non_boolean_eligible" });
    }
  });

  it("refuses a falsy non-boolean too, rather than reading it as no", () => {
    // Guessing "no" is safer than guessing "yes", but it is still guessing, and it would hide
    // a broken integration behind a campaign that silently skipped everybody.
    for (const body of ['{"eligible":0}', '{"eligible":""}', '{"eligible":null}']) {
      expect(readPredialDecision(body), body).toEqual({ decision: "failed", code: "non_boolean_eligible" });
    }
  });

  it("refuses a body that is not a JSON object", () => {
    for (const body of ["true", '"eligible"', "[]", "[{\"eligible\":true}]", "42", "null"]) {
      expect(readPredialDecision(body).decision, body).toBe("failed");
    }
  });

  it("refuses malformed JSON", () => {
    for (const body of ["", "{", '{"eligible":tru}', "<html>error</html>"]) {
      expect(readPredialDecision(body), body).toEqual({ decision: "failed", code: "malformed_body" });
    }
  });

  it("is not fooled by an eligible smuggled onto the prototype", () => {
    // JSON.parse creates a real own `__proto__` property rather than setting a prototype, so
    // `eligible` is genuinely absent. `Object.hasOwn` is what keeps that an honest answer.
    expect(readPredialDecision('{"__proto__":{"eligible":true}}'))
      .toEqual({ decision: "failed", code: "missing_eligible" });
  });
});

/**
 * The destination check the pre-dial client runs before every request, and again against
 * re-resolved DNS before it connects. Asserted here against the shared primitive so a campaign
 * server URL is provably held to the same standard as every other outbound destination.
 */
describe("pre-dial destinations", () => {
  it("refuses the addresses an SSRF payload would reach for", () => {
    for (const host of [
      "localhost", "127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.1",
      "169.254.169.254", "0.0.0.0", "::1", "::", "fd00::1", "metadata.local",
    ]) {
      expect(isForbiddenLiteralHost(host), host).toBe(true);
    }
  });

  it("refuses plaintext, embedded credentials and non-public hosts in a URL", () => {
    for (const url of [
      "http://hooks.example.com/predial",
      "https://user:pass@hooks.example.com/predial",
      "https://localhost/predial",
      "https://169.254.169.254/latest/meta-data",
      "not-a-url",
    ]) {
      expect(isPublicHttpsUrl(url), url).toBe(false);
    }
  });

  it("accepts an ordinary public HTTPS destination", () => {
    expect(isPublicHttpsUrl("https://hooks.example.com/predial")).toBe(true);
    expect(isPublicHttpsUrl("https://hooks.example.com:8443/predial?x=1")).toBe(true);
  });
});
