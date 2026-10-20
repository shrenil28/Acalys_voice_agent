import { describe, expect, it, vi } from "vitest";
import { TelnyxSipTerminationAdapter } from "../../src/modules/telephony/providers/telnyx/telnyx-sip-termination.adapter.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function adapter(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  return new TelnyxSipTerminationAdapter("KEY_test_0123456789abcdef", { fetch });
}

const name = "acalys-outbound:lkout_1";
const prefix = "acalys-outbound-auth:lkout_1:g";

describe("the Telnyx termination adapter", () => {
  it("finds only the exact owned profile and reads its destinations", async () => {
    const fetch = vi.fn(async () => respond(200, { data: [
      { id: "1", name: `${name}-copy`, whitelisted_destinations: ["US"], enabled: true },
      { id: "2", name, whitelisted_destinations: ["CA", "US"], enabled: false },
    ] }));
    await expect(adapter(fetch).findProfile(name)).resolves.toEqual({ id: "2", name, destinations: ["CA", "US"], enabled: false });
    await expect(adapter(async () => respond(200, { data: [{ id: "1", name }, { id: "2", name }] })).findProfile(name))
      .rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
  });

  it("creates a conversational profile limited to the given destinations", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { data: { id: "p9" } }));
    await expect(adapter(fetch).createProfile({ name, destinations: ["CA", "US"] })).resolves.toEqual({ id: "p9" });
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
      name, traffic_type: "conversational", service_plan: "global", usage_payment_method: "rate-deck",
      enabled: true, whitelisted_destinations: ["CA", "US"],
    });
  });

  it("creates a credential connection nobody can call into, attached to the profile", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { data: { id: "c1" } }));
    await adapter(fetch).createCredential({ name: `${prefix}1`, userName: "acxabcdef012345g1", password: "A1secretz9", profileId: "p9" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.telnyx.com/v2/credential_connections");
    expect(JSON.parse(String(init.body))).toEqual({
      connection_name: `${prefix}1`, user_name: "acxabcdef012345g1", password: "A1secretz9", active: true,
      sip_uri_calling_preference: "disabled", outbound: { outbound_voice_profile_id: "p9" },
    });
  });

  it("lists only connections whose name starts with the owned prefix, exactly", async () => {
    const fetch = async () => respond(200, { data: [
      { id: "c1", connection_name: `${prefix}1`, user_name: "u1", active: true, sip_uri_calling_preference: "disabled", outbound: { outbound_voice_profile_id: "p9" } },
      { id: "c2", connection_name: `ACALYS-OUTBOUND-AUTH:lkout_1:g2`, user_name: "u2" },
      { id: "c3", connection_name: `other-${prefix}3`, user_name: "u3" },
    ] });
    await expect(adapter(fetch).listCredentials(prefix)).resolves.toEqual([
      { id: "c1", name: `${prefix}1`, userName: "u1", profileId: "p9", active: true, sipUriCalling: "disabled" },
    ]);
  });

  it("classifies Telnyx failures once, carrying no provider text", async () => {
    await expect(adapter(async () => respond(401)).findProfile(name)).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(adapter(async () => respond(422)).createProfile({ name, destinations: [] })).rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(adapter(async () => respond(503)).listCredentials(prefix)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(adapter(async () => { throw new Error("socket"); }).findProfile(name)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(adapter(async () => respond(404)).deleteCredential("c1")).rejects.toBeInstanceOf(OutboundTrunkObjectGoneError);
  });
});
