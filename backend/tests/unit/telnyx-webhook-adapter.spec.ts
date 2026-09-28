import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  telnyxMicros,
  normalizeTelnyxHangup,
  TELNYX_SIGNATURE_TOLERANCE_SECONDS,
  TelnyxWebhookAdapter,
} from "../../src/modules/telephony/providers/telnyx/telnyx-webhook.adapter.js";
import { telnyxAccountIdentifier } from "../../src/modules/telephony/providers/telnyx/telnyx-credentials.js";
import { carrierWebhookAdapterFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import { telnyxLegState } from "../../src/modules/telephony/providers/telnyx/telnyx-call-commands.adapter.js";

function account(): { privateKey: KeyObject; publicKey: string } {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  return { privateKey: pair.privateKey, publicKey: der.subarray(der.length - 32).toString("base64") };
}

const owner = account();
const stranger = account();
const credentials = { apiKey: `KEY${"a".repeat(40)}`, publicKey: owner.publicKey };
const adapter = new TelnyxWebhookAdapter(credentials);
const now = new Date("2026-09-27T12:00:00.000Z");
const nowSeconds = String(Math.floor(now.getTime() / 1000));

function event(eventType: string, payload: Record<string, unknown> = {}, id = "0ccc7b54-4df3-4bca-a65a-3da1ecc777f0") {
  return {
    data: {
      record_type: "event",
      id,
      event_type: eventType,
      occurred_at: "2026-09-27T11:59:59.500000Z",
      payload: {
        call_control_id: "v3:MdI91X4lWFEs7IgbBEOT9M4AigoY08M0WWZFISt1Yw2axZ_IiE4pqg",
        connection_id: "1684641123236054244",
        call_leg_id: "leg-1",
        call_session_id: "session-1",
        from: "+14155550100",
        to: "+14155550199",
        direction: "incoming",
        state: "parked",
        ...payload,
      },
    },
    meta: { attempt: 1, delivered_to: "https://acalys.example/carrier/telnyx/events/x" },
  };
}

/** A request exactly as Telnyx sends it: `timestamp|body` signed with the account's key. */
function signed(body: unknown, options: { key?: KeyObject; timestamp?: string; receivedAt?: Date } = {}) {
  const rawBody = Buffer.from(JSON.stringify(body), "utf8");
  const timestamp = options.timestamp ?? nowSeconds;
  const signature = sign(null, Buffer.concat([Buffer.from(`${timestamp}|`), rawBody]), options.key ?? owner.privateKey).toString("base64");
  return {
    form: "signed_body" as const,
    rawBody,
    headers: { "telnyx-signature-ed25519": signature, "telnyx-timestamp": timestamp },
    receivedAt: options.receivedAt ?? now,
  };
}

describe("Telnyx webhook authentication", () => {
  it("reads an incoming call only after its signature verifies under the account's key", () => {
    const result = adapter.authenticateAndNormalize(signed(event("call.initiated")));
    expect(result).toEqual({
      kind: "authenticated",
      evidence: {
        identity: { source: "provider_event_id", key: "0ccc7b54-4df3-4bca-a65a-3da1ecc777f0" },
        sequence: null,
        occurredAt: new Date("2026-09-27T11:59:59.500Z"),
        facts: { schemaVersion: 1, kind: "inbound_call" },
      },
      event: {
        schemaVersion: 1,
        kind: "inbound_call",
        provider: "telnyx",
        accountIdentifier: telnyxAccountIdentifier(credentials),
        providerCallId: "v3:MdI91X4lWFEs7IgbBEOT9M4AigoY08M0WWZFISt1Yw2axZ_IiE4pqg",
        to: "+14155550199",
        from: "+14155550100",
        carrierApplicationId: "1684641123236054244",
      },
    });
    // The ledger's facts never carry a number.
    expect(JSON.stringify((result as { evidence: unknown }).evidence)).not.toContain("+1415");
  });

  it("rejects another account's signature, a changed byte, and a moved timestamp", () => {
    expect(adapter.authenticateAndNormalize(signed(event("call.initiated"), { key: stranger.privateKey }))).toEqual({ kind: "rejected" });

    const tampered = signed(event("call.initiated"));
    const body = tampered.rawBody.toString("utf8").replace("+14155550199", "+14155550198");
    expect(adapter.authenticateAndNormalize({ ...tampered, rawBody: Buffer.from(body) })).toEqual({ kind: "rejected" });

    // Whitespace the parser would ignore still changes the signed bytes.
    expect(adapter.authenticateAndNormalize({ ...tampered, rawBody: Buffer.concat([tampered.rawBody, Buffer.from(" ")]) }))
      .toEqual({ kind: "rejected" });

    const moved = signed(event("call.initiated"));
    expect(adapter.authenticateAndNormalize({
      ...moved, headers: { ...moved.headers, "telnyx-timestamp": String(Number(nowSeconds) + 1) },
    })).toEqual({ kind: "rejected" });
  });

  it("refuses a replay outside the window, either way, and accepts one at its edge", () => {
    const at = (offset: number) => adapter.authenticateAndNormalize(signed(event("call.initiated"), {
      timestamp: String(Number(nowSeconds) + offset),
    })).kind;
    expect(at(-TELNYX_SIGNATURE_TOLERANCE_SECONDS)).toBe("authenticated");
    expect(at(TELNYX_SIGNATURE_TOLERANCE_SECONDS)).toBe("authenticated");
    expect(at(-TELNYX_SIGNATURE_TOLERANCE_SECONDS - 1)).toBe("rejected");
    expect(at(TELNYX_SIGNATURE_TOLERANCE_SECONDS + 1)).toBe("rejected");
  });

  it("rejects missing or malformed headers, a form request, and an oversized body", () => {
    const request = signed(event("call.initiated"));
    for (const headers of [
      {},
      { "telnyx-timestamp": nowSeconds },
      { "telnyx-signature-ed25519": request.headers["telnyx-signature-ed25519"] },
      { ...request.headers, "telnyx-timestamp": "1e9" },
      { ...request.headers, "telnyx-signature-ed25519": "not base64!" },
      { ...request.headers, "telnyx-signature-ed25519": Buffer.alloc(64).toString("base64") },
    ]) {
      expect(adapter.authenticateAndNormalize({ ...request, headers }), JSON.stringify(headers)).toEqual({ kind: "rejected" });
    }
    expect(adapter.authenticateAndNormalize({
      form: "form", eventKind: "inbound_call", canonicalUrl: "https://x", signature: "s", params: {},
    })).toEqual({ kind: "rejected" });
    const huge = event("call.initiated", { padding: "x".repeat(70_000) });
    expect(adapter.authenticateAndNormalize(signed(huge))).toEqual({ kind: "rejected" });
  });

  it("refuses a signed body that is not an event envelope", () => {
    for (const body of [
      { data: { ...event("call.initiated").data, record_type: "call" } },
      { data: { ...event("call.initiated").data, id: "" } },
      { data: { ...event("call.initiated").data, event_type: "CALL INITIATED" } },
      { data: { ...event("call.initiated").data, payload: [] } },
      [],
      "call.initiated",
    ]) {
      expect(adapter.authenticateAndNormalize(signed(body)), JSON.stringify(body)).toEqual({ kind: "rejected" });
    }
  });

  it("acknowledges genuine events Acalys does not act on, without reading them as calls", () => {
    const identity = { source: "provider_event_id", key: "0ccc7b54-4df3-4bca-a65a-3da1ecc777f0" };
    // A leg Acalys placed (the bridge into LiveKit) reports itself as outgoing.
    expect(adapter.authenticateAndNormalize(signed(event("call.initiated", { direction: "outgoing" }))))
      .toEqual({ kind: "authenticated_ignored", identity });
    expect(adapter.authenticateAndNormalize(signed(event("call.speak.ended")))).toEqual({ kind: "authenticated_ignored", identity });
    expect(adapter.authenticateAndNormalize(signed(event("call.hangup", { call_control_id: "x".repeat(129) }))))
      .toEqual({ kind: "authenticated_ignored", identity });
  });

  it("settles the call as answered when it is bridged, and reads the hangup", () => {
    const bridged = adapter.authenticateAndNormalize(signed(event("call.bridged")));
    expect(bridged).toMatchObject({
      kind: "authenticated",
      event: { kind: "voice_status", observation: { settlement: { kind: "answered" } }, carrierApplicationId: "1684641123236054244" },
      evidence: { facts: { kind: "voice_status", status: "in-progress", sipResponseCode: null } },
    });
    const busy = adapter.authenticateAndNormalize(signed(event("call.hangup", {
      hangup_cause: "user_busy", sip_hangup_cause: "486", hangup_source: "callee",
    })));
    expect(busy).toMatchObject({
      event: { observation: { settlement: { kind: "not_answered", code: "carrier_reported_busy" }, terminal: { connected: false } } },
      evidence: { facts: { status: "busy", sipResponseCode: 486, durationSeconds: null, answeredBy: null } },
    });
    const unspecified = adapter.authenticateAndNormalize(signed(event("call.hangup", { sip_hangup_cause: "unspecified" })));
    expect(unspecified).toMatchObject({ evidence: { facts: { status: "other", sipResponseCode: null } } });
  });

  it("maps every documented hangup cause, and never lets an unknown one end an answered call", () => {
    expect(normalizeTelnyxHangup("normal_clearing").observation).toEqual({
      settlement: { kind: "inconclusive" }, terminal: { connected: true, endedReason: "carrier_completed" },
    });
    expect(normalizeTelnyxHangup("time_limit").status).toBe("completed");
    expect(normalizeTelnyxHangup("no_answer").observation.settlement).toEqual({ kind: "not_answered", code: "carrier_reported_no_answer" });
    expect(normalizeTelnyxHangup("timeout").status).toBe("no-answer");
    expect(normalizeTelnyxHangup("originator_cancel").status).toBe("canceled");
    expect(normalizeTelnyxHangup("call_rejected").observation.settlement).toEqual({ kind: "not_answered", code: "carrier_reported_rejected" });
    expect(normalizeTelnyxHangup("not_found").status).toBe("failed");
    expect(normalizeTelnyxHangup("something_new").observation).toEqual({
      settlement: { kind: "inconclusive" }, terminal: { connected: false, endedReason: "carrier_ended_unspecified" },
    });
  });

  it("credits the caller's call with evidence from the leg Acalys placed, never with that leg's hangup", () => {
    const callerLeg = "v3:MdI91X4lWFEs7IgbBEOT9M4AigoY08M0WWZFISt1Yw2axZ_IiE4pqg";
    const state = telnyxLegState(callerLeg);
    const placed = { call_control_id: "v3:leg-b", client_state: state, direction: "outgoing" };
    expect(adapter.authenticateAndNormalize(signed(event("call.answered", placed)))).toMatchObject({
      kind: "authenticated", event: { kind: "voice_status", providerCallId: callerLeg, observation: { settlement: { kind: "answered" } } },
    });
    // Failing before it connected is the caller's call never connecting; ending normally is not the caller's end.
    expect(adapter.authenticateAndNormalize(signed(event("call.hangup", { ...placed, hangup_cause: "user_busy" }))))
      .toMatchObject({ event: { providerCallId: callerLeg, observation: { settlement: { kind: "not_answered", code: "carrier_reported_busy" } } } });
    expect(adapter.authenticateAndNormalize(signed(event("call.hangup", { ...placed, hangup_cause: "normal_clearing" }))))
      .toMatchObject({ kind: "authenticated_ignored" });
    // The caller's own leg carries the same state after the transfer, and is itself.
    expect(adapter.authenticateAndNormalize(signed(event("call.hangup", { client_state: state, hangup_cause: "normal_clearing" }))))
      .toMatchObject({ event: { providerCallId: callerLeg, observation: { terminal: { connected: true } } } });
    // State Acalys did not write is not read as a leg reference.
    expect(adapter.authenticateAndNormalize(signed(event("call.bridged", { call_control_id: "v3:x", client_state: Buffer.from("other").toString("base64") }))))
      .toMatchObject({ event: { providerCallId: "v3:x" } });
  });

  it("reads money as exact millionths, and refuses anything that is not a plain amount", () => {
    expect(telnyxMicros("0.0106")).toBe(10_600);
    expect(telnyxMicros("12")).toBe(12_000_000);
    expect(telnyxMicros("0.0000005")).toBe(1);
    expect(telnyxMicros("0.0000004")).toBe(0);
    // 0.1 + 0.2 is not 0.30000000000000004 here.
    expect(telnyxMicros("0.3")).toBe(300_000);
    for (const bad of ["-1", "1e3", "", "0.", ".5", "1,5", 0.5, null]) expect(telnyxMicros(bad), String(bad)).toBeNull();
  });

  it("reads a leg's cost, credited to the caller's call when the leg was one Acalys placed", () => {
    const callerLeg = "v3:MdI91X4lWFEs7IgbBEOT9M4AigoY08M0WWZFISt1Yw2axZ_IiE4pqg";
    const cost = (payload: Record<string, unknown>) => adapter.authenticateAndNormalize(signed(event("call.cost", {
      status: "success", total_cost: "0.0106", billed_duration_secs: 120,
      cost_parts: [{ call_part: "call-control", cost: "0.0056", currency: "USD" }, { call_part: "sip-trunking", cost: "0.0050", currency: "USD" }],
      ...payload,
    })));
    expect(cost({})).toMatchObject({
      kind: "authenticated",
      event: { kind: "call_cost", providerCallId: callerLeg, providerLegId: callerLeg, cost: { micros: 10_600, currency: "USD", billedSeconds: 120 } },
      evidence: { facts: { kind: "call_cost", micros: 10_600, currency: "USD", billedSeconds: 120 } },
    });
    expect(cost({ call_control_id: "v3:leg-b", client_state: telnyxLegState(callerLeg) })).toMatchObject({
      event: { providerCallId: callerLeg, providerLegId: "v3:leg-b" },
    });
    expect(cost({ status: "failed" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(cost({ total_cost: "n/a" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(cost({ cost_parts: [{ currency: "USD" }, { currency: "EUR" }] })).toMatchObject({ kind: "authenticated_ignored" });
  });

  it("is the registry's adapter for Telnyx", () => {
    expect(carrierWebhookAdapterFactory("telnyx")?.(credentials).eventKinds).toEqual(["inbound_call", "voice_status", "call_cost"]);
  });
});
