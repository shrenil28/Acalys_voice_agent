import { describe, expect, it, vi } from "vitest";
import {
  TelnyxCallCommandsAdapter,
  telnyxCallerLegFromState,
  telnyxLegState,
} from "../../src/modules/telephony/providers/telnyx/telnyx-call-commands.adapter.js";

function respond(status: number): Response {
  return new Response("{}", { status, headers: { "content-type": "application/json" } });
}

const plan = {
  uri: "sip:room-1@abc.sip.livekit.cloud;transport=tcp",
  username: "acalys-in",
  password: "sip-secret",
  headers: {},
};

describe("Telnyx call commands", () => {
  it("connects the call to the frozen room over the plan's transport, tagging both legs", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200));
    const outcome = await new TelnyxCallCommandsAdapter("KEY_test_0123456789abcdef", { fetch }).transfer("v3:a", plan, "acalys-answer-adm1");
    expect(outcome).toEqual({ kind: "sent" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.telnyx.com/v2/calls/v3%3Aa/actions/transfer");
    expect(JSON.parse(String(init.body))).toEqual({
      to: plan.uri,
      sip_transport_protocol: "TCP",
      sip_auth_username: "acalys-in",
      sip_auth_password: "sip-secret",
      client_state: telnyxLegState("v3:a"),
      target_leg_client_state: telnyxLegState("v3:a"),
      command_id: "acalys-answer-adm1",
    });
    expect(telnyxCallerLegFromState(telnyxLegState("v3:a"))).toBe("v3:a");
    expect(telnyxCallerLegFromState("not-ours")).toBeNull();
  });

  it("renders each refusal with its SIP meaning", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200));
    const commands = new TelnyxCallCommandsAdapter("KEY_test_0123456789abcdef", { fetch });
    await commands.reject("v3:a", "busy", "c1");
    await commands.reject("v3:a", "reject", "c2");
    await commands.reject("v3:a", "temporary_failure", "c3");
    await commands.reject("v3:a", "not_found", "c4");
    await commands.hangup("v3:a", "c5");
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).cause))
      .toEqual(["USER_BUSY", "CALL_REJECTED", "TEMPORARILY_UNAVAILABLE", "NOT_FOUND", undefined]);
    expect(fetch.mock.calls[4]![0]).toBe("https://api.telnyx.com/v2/calls/v3%3Aa/actions/hangup");
  });

  it("tells a call that is gone from an outage and from a refusal", async () => {
    const outcome = (status: number) =>
      new TelnyxCallCommandsAdapter("KEY_test_0123456789abcdef", { fetch: async () => respond(status) }).transfer("v3:a", plan, "c");
    await expect(outcome(422)).resolves.toEqual({ kind: "call_gone" });
    await expect(outcome(404)).resolves.toEqual({ kind: "call_gone" });
    await expect(outcome(503)).resolves.toEqual({ kind: "unavailable" });
    await expect(outcome(429)).resolves.toEqual({ kind: "unavailable" });
    await expect(outcome(401)).resolves.toEqual({ kind: "refused" });
    await expect(new TelnyxCallCommandsAdapter("KEY_test_0123456789abcdef", { fetch: async () => { throw new Error("x"); } })
      .reject("v3:a", "busy", "c")).resolves.toEqual({ kind: "unavailable" });
  });
});
