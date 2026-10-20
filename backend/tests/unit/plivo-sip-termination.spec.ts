import { describe, expect, it, vi } from "vitest";
import { PlivoSipTerminationAdapter } from "../../src/modules/telephony/providers/plivo/plivo-sip-termination.adapter.js";
import {
  desiredOutboundTrunkSpec,
  isValidPlivoSipPassword,
  newOutboundSipPassword,
  outboundCredentialUsername,
  outboundTrunkSpecRevision,
  ownedCredentialGeneration,
  PLIVO_TERMINATION_MARKER,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { OutboundTrunkObjectGoneError, OutboundTrunkRefusedError } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

const credentials = { authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };
const bindingId = "lkout_01k0example0000000000000000";

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Plivo outbound credentials", () => {
  it("fits Plivo's username and password rules, every time", () => {
    for (const generation of [1, 7, 999_999]) {
      expect(outboundCredentialUsername(bindingId, generation, "plivo")).toMatch(/^[A-Za-z0-9]{5,20}$/);
    }
    expect(() => outboundCredentialUsername(bindingId, 10_000_000, "plivo")).toThrow();
    expect(ownedCredentialGeneration(outboundCredentialUsername(bindingId, 3, "plivo"), bindingId, "plivo")).toBe(3);
    const seen = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const password = newOutboundSipPassword("plivo");
      expect(isValidPlivoSipPassword(password), password).toBe(true);
      expect(password).toHaveLength(20);
      seen.add(password);
    }
    expect(seen.size).toBe(200);
    // Other carriers keep their own generator.
    expect(newOutboundSipPassword("twilio").length).toBeGreaterThan(20);
  });

  it("marks the binding with Plivo's domain marker and resolves LiveKit's address later", () => {
    const spec = desiredOutboundTrunkSpec({ bindingId, provider: "plivo", callerNumbers: ["+918012345678"], secretGeneration: 1 });
    expect(spec.carrier.domainName).toBe(PLIVO_TERMINATION_MARKER);
    expect(spec.carrier.transferMode).toBeNull();
    expect(spec.carrier.destinations).toBeNull();
    expect(spec.livekit.address).toBe("");
    expect(spec.livekit.headers).toEqual({});
    expect(outboundTrunkSpecRevision(spec)).toBe(outboundTrunkSpecRevision(
      desiredOutboundTrunkSpec({ bindingId, provider: "plivo", callerNumbers: ["+918012345678"], secretGeneration: 1 }),
    ));
  });
});

describe("the Plivo termination adapter", () => {
  it("pages through trunks and keeps only the owned outbound ones", async () => {
    const page = (offset: number) => Array.from({ length: offset === 0 ? 20 : 3 }, (_, index) => ({
      trunk_id: `${offset + index}`, name: index === 1 && offset === 20 ? "acalys-outbound-lkout_1-trunk:g2" : `other-${offset + index}`,
      trunk_domain: `${offset + index}.zt.plivo.com`, trunk_status: "enabled", trunk_direction: "outbound", credential_uuid: "c",
    }));
    const fetch = vi.fn(async (url: string) => respond(200, { objects: page(Number(new URL(url).searchParams.get("offset"))) }));
    const trunks = await new PlivoSipTerminationAdapter(credentials, { fetch }).listTrunks("acalys-outbound-lkout_1-trunk:g");
    expect(trunks).toEqual([{
      id: "21", name: "acalys-outbound-lkout_1-trunk:g2", domain: "21.zt.plivo.com", enabled: true, direction: "outbound", credentialId: "c",
    }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new URL(fetch.mock.calls[0]![0]).searchParams.get("trunk_direction")).toBe("outbound");
  });

  it("creates the credential, then an enabled outbound trunk using it", async () => {
    const fetch = vi.fn(async (url: string, _init: RequestInit) => respond(201, url.includes("Credential")
      ? { credential_uuid: "cred-1" } : { trunk_id: "trunk-1" }));
    const adapter = new PlivoSipTerminationAdapter(credentials, { fetch });
    await expect(adapter.createCredential({ name: "n", username: "acxabcdef0123g1", password: "Aabcdefghijklmnopz9!" }))
      .resolves.toEqual({ id: "cred-1" });
    await expect(adapter.createTrunk({ name: "t", credentialId: "cred-1" })).resolves.toEqual({ id: "trunk-1" });
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({
      name: "t", trunk_direction: "outbound", trunk_status: "enabled", secure: false, credential_uuid: "cred-1",
    });
  });

  it("classifies refusals and absences once", async () => {
    await expect(new PlivoSipTerminationAdapter(credentials, { fetch: async () => respond(401) }).listTrunks("x"))
      .rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(new PlivoSipTerminationAdapter(credentials, { fetch: async () => respond(404) }).deleteTrunk("x"))
      .rejects.toBeInstanceOf(OutboundTrunkObjectGoneError);
  });
});
