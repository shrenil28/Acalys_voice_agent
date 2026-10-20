import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { twilioEventEvidence } from "../../src/modules/telephony/providers/twilio/twilio-webhook.adapter.js";

/**
 * The carrier data retention policy (docs/TELEPHONY_CARRIER_DATA_RETENTION.md), as code.
 *
 * Carrier requests carry phone numbers, caller names and account identifiers. The policy is that
 * none of it reaches an unbounded log, and the only durable record of a request is the ledger's
 * redacted facts. These checks make a change that breaks either fail here, not in an audit.
 */
const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const INGRESS = [
  "modules/calls/inbound/carrier-webhook.controller.ts",
  "modules/calls/inbound/carrier-webhook.service.ts",
  "modules/calls/inbound/carrier-webhook-body.ts",
  "modules/calls/inbound/carrier-event-ledger.service.ts",
  "modules/calls/inbound/inbound-callback.service.ts",
  "modules/telephony/carrier-call-facts.service.ts",
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("carrier data never reaches a log", () => {
  it("has no logger or console on the carrier ingress and facts paths", () => {
    const files = [...INGRESS.map((file) => join(SRC, file)), ...filesUnder(join(SRC, "modules/telephony/providers"))];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      // A log line here would be the first place a caller's number or name persisted outside
      // the ledger's redacted facts. Anything that must be reported goes through a closed code.
      expect(source, file).not.toMatch(/\bconsole\.\w+\(|\bnew Logger\(|\bthis\.logger\b/);
    }
  });

  it("keeps ledger facts to closed vocabularies whatever a carrier sends", () => {
    const hostile: Record<string, string> = {
      AccountSid: "AC123", CallSid: "CA123", To: "+14155550100", From: "+14155550999", Caller: "+14155550999",
      CallerName: "Ada Lovelace", CallerCity: "London", ForwardedFrom: "+442071234567",
      CallStatus: "completed", CallDuration: "5", SipResponseCode: "200", AnsweredBy: "human",
      StirVerstat: "TN-Validation-Passed-A", Digits: "1234",
    };
    for (const kind of ["inbound_call", "voice_status"] as const) {
      const { facts } = twilioEventEvidence(kind, "https://carrier.acalys.test/carrier/twilio/x/pn", hostile);
      expect(Object.keys(facts).sort()).toEqual(kind === "inbound_call"
        ? ["kind", "schemaVersion"]
        : ["answeredBy", "durationSeconds", "kind", "schemaVersion", "sipResponseCode", "status"]);
      const serialized = JSON.stringify(facts);
      for (const value of ["+1", "+44", "Ada", "London", "AC123", "CA123", "1234", "TN-"]) {
        expect(serialized, `${kind}: ${value}`).not.toContain(value);
      }
    }
  });
});
