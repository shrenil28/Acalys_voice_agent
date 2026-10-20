import { describe, expect, it, vi } from "vitest";
import { VobizSipTerminationAdapter } from "../../src/modules/telephony/providers/vobiz/vobiz-sip-termination.adapter.js";
import {
  desiredOutboundTrunkSpec,
  outboundCredentialUsername,
  outboundCredentialUsernamePrefix,
  outboundTrunkSpecRevision,
  ownedCredentialGeneration,
  VOBIZ_TERMINATION_MARKER,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { providersWithSipTerminationAdapter } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";

const credentials = { authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };
const bindingId = "lkout_01k0example0000000000000000";
const base = `https://api.vobiz.ai/api/v1/Account/${credentials.authId}`;

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Vobiz outbound credentials and spec", () => {
  it("uses letters-and-digits usernames Acalys can recognise by generation", () => {
    const username = outboundCredentialUsername(bindingId, 3, "vobiz");
    expect(username).toMatch(/^[A-Za-z0-9]+$/);
    expect(username.startsWith(outboundCredentialUsernamePrefix(bindingId, "vobiz"))).toBe(true);
    expect(ownedCredentialGeneration(username, bindingId, "vobiz")).toBe(3);
    expect(ownedCredentialGeneration(outboundCredentialUsername("lkout_other", 3, "vobiz"), bindingId, "vobiz")).toBeNull();
  });

  it("records Vobiz's marker, resolves the address later, and dials over UDP", () => {
    const spec = desiredOutboundTrunkSpec({ bindingId, provider: "vobiz", callerNumbers: ["+918012345678"], secretGeneration: 1 });
    expect(spec.carrier).toMatchObject({ domainName: VOBIZ_TERMINATION_MARKER, transferMode: null, destinations: null });
    expect(spec.livekit).toMatchObject({ address: "", transport: "udp", headers: {} });
    // Every other carrier still dials over TCP, so their revisions are unchanged.
    expect(desiredOutboundTrunkSpec({ bindingId, provider: "plivo", callerNumbers: ["+918012345678"], secretGeneration: 1 }).livekit.transport).toBe("tcp");
    expect(outboundTrunkSpecRevision(spec)).not.toBe(outboundTrunkSpecRevision({ ...spec, livekit: { ...spec.livekit, transport: "tcp" } }));
    expect(providersWithSipTerminationAdapter()).toContain("vobiz");
  });
});

describe("the Vobiz termination adapter", () => {
  const trunkObject = (overrides: Record<string, unknown> = {}) => ({
    trunk_id: "aabbccdd-1234", name: "acalys-outbound-lkout_1", trunk_domain: "aabbccdd-1234.sip.vobiz.ai",
    trunk_status: "active", trunk_direction: "both", concurrent_calls_limit: 25, ...overrides,
  });

  it("finds the one trunk with the exact name across pages, and fails closed on duplicates or endless lists", async () => {
    const page = (offset: number) => Array.from({ length: offset === 0 ? 100 : 1 }, (_, index) =>
      offset === 100 ? trunkObject() : trunkObject({ trunk_id: `x${index}`, name: `other-${index}` }));
    const fetch = vi.fn(async (url: string) => respond(200, { objects: page(Number(new URL(url).searchParams.get("offset"))) }));
    await expect(new VobizSipTerminationAdapter(credentials, { fetch }).findTrunk("acalys-outbound-lkout_1")).resolves.toEqual({
      id: "aabbccdd-1234", name: "acalys-outbound-lkout_1", domain: "aabbccdd-1234.sip.vobiz.ai", enabled: true, direction: "both",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(200, { objects: [trunkObject(), trunkObject()] }) })
      .findTrunk("acalys-outbound-lkout_1")).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(200, { objects: page(0) }) })
      .findTrunk("acalys-outbound-lkout_1")).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    // A "trunk" that would point LiveKit somewhere other than Vobiz is not believed.
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(200, { objects: [trunkObject({ trunk_domain: "evil.example" })] }) })
      .findTrunk("acalys-outbound-lkout_1")).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(200, { objects: [trunkObject({ trunk_status: "disabled" })] }) })
      .findTrunk("acalys-outbound-lkout_1")).resolves.toMatchObject({ enabled: false });
  });

  it("creates an outbound trunk, then raises it to the account's own ceiling", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/auth/me")) return respond(200, { auth_id: credentials.authId, concurrent_calls_limit: 46 });
      return respond(init.method === "POST" ? 201 : 200, { trunk_id: "t-1", trunk_domain: "t-1.sip.vobiz.ai" });
    });
    await expect(new VobizSipTerminationAdapter(credentials, { fetch }).createTrunk({ name: "acalys-outbound-lkout_1" })).resolves.toEqual({ id: "t-1" });
    expect(fetch.mock.calls[0]![0]).toBe(`${base}/trunks`);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ name: "acalys-outbound-lkout_1", trunk_type: "OUTBOUND", max_concurrent_calls: 10 });
    const [raiseUrl, raise] = fetch.mock.calls[2]!;
    expect(raiseUrl).toBe(`${base}/trunks/t-1`);
    expect(raise.method).toBe("PUT");
    expect(JSON.parse(String(raise.body))).toEqual({ name: "acalys-outbound-lkout_1", max_concurrent_calls: 46, enabled: true });
  });

  it("re-enables a trunk without touching the concurrency the customer chose", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => respond(200, init.method === "GET" ? trunkObject({ concurrent_calls_limit: 7 }) : {}));
    await new VobizSipTerminationAdapter(credentials, { fetch }).repairTrunk("aabbccdd-1234", { name: "acalys-outbound-lkout_1" });
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({ name: "acalys-outbound-lkout_1", max_concurrent_calls: 7, enabled: true });
  });

  it("lists credentials by owned username prefix, and never sends or reads a password it did not set", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "GET") return respond(200, { objects: [
        { id: "c-1", username: "acxabcg1", password: "<redacted>", enabled: true },
        { id: "c-2", username: "office_phone_01", password: "<redacted>", enabled: true },
        { id: "c-3", username: "acxabcg2", password: "<redacted>", enabled: false },
      ] });
      return respond(201, { id: "c-9", username: "acxabcg3" });
    });
    const adapter = new VobizSipTerminationAdapter(credentials, { fetch });
    await expect(adapter.listCredentials("acxabcg")).resolves.toEqual([
      { id: "c-1", username: "acxabcg1", enabled: true }, { id: "c-3", username: "acxabcg2", enabled: false },
    ]);
    expect(fetch.mock.calls[0]![0]).toContain(`${base}/trunks/credentials?`);
    await expect(adapter.createCredential({ username: "acxabcg3", password: "Asecretpasswordz9" })).resolves.toEqual({ id: "c-9" });
    expect(fetch.mock.calls[1]![0]).toBe(`${base}/credentials`);
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({ username: "acxabcg3", password: "Asecretpasswordz9" });
    await adapter.setCredentialPassword("c-3", "Anotherpasswordz9");
    expect(fetch.mock.calls[2]![1]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(fetch.mock.calls[2]![1].body))).toEqual({ password: "Anotherpasswordz9", enabled: true });
  });

  it("classifies refusals and absences once", async () => {
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(401) }).listCredentials("x"))
      .rejects.toBeInstanceOf(OutboundTrunkRefusedError);
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(404) }).deleteTrunk("x"))
      .rejects.toBeInstanceOf(OutboundTrunkObjectGoneError);
    await expect(new VobizSipTerminationAdapter(credentials, { fetch: async () => respond(409) }).createCredential({ username: "a", password: "b" }))
      .rejects.toBeInstanceOf(OutboundTrunkRefusedError);
  });
});
