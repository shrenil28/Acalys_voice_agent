import { describe, expect, it } from "vitest";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import {
  TwilioSipTerminationAdapter,
  type TwilioTerminationClient,
} from "../../src/modules/telephony/providers/twilio/twilio-sip-termination.adapter.js";

const names = { trunkFriendlyName: "acalys-outbound:lkout_1", credentialListFriendlyName: "acalys-outbound-auth:lkout_1" };

function httpError(status: number): Error {
  return Object.assign(new Error("provider said something that must never be propagated"), { status });
}

function fakeClient(overrides: Partial<TwilioTerminationClient> = {}): TwilioTerminationClient {
  return {
    listTrunks: async () => [
      { sid: "TK1", friendlyName: names.trunkFriendlyName, domainName: "acalys-x.pstn.twilio.com", transferMode: "enable-all" },
      { sid: "TKother", friendlyName: "customer trunk", domainName: "customer.pstn.twilio.com", transferMode: "enable-all" },
    ],
    createTrunk: async () => ({ sid: "TKnew" }),
    updateTrunkTransferMode: async () => undefined,
    removeTrunk: async () => undefined,
    listTrunkCredentialLists: async () => [{ sid: "CL1" }],
    attachCredentialList: async () => undefined,
    listCredentialLists: async () => [
      { sid: "CL1", friendlyName: names.credentialListFriendlyName },
      { sid: "CLother", friendlyName: "customer list" },
    ],
    createCredentialList: async () => ({ sid: "CLnew" }),
    removeCredentialList: async () => undefined,
    listCredentials: async () => [{ sid: "CR1", username: "acx-abc-g1" }, { sid: "CR2", username: "acx-abc-g2" }],
    createCredential: async () => undefined,
    removeCredential: async () => undefined,
    ...overrides,
  };
}

describe("Twilio SIP termination adapter", () => {
  it("observes only objects carrying this binding's exact names", async () => {
    const observed = await new TwilioSipTerminationAdapter(fakeClient()).observe(names);
    expect(observed).toEqual({
      trunk: {
        sid: "TK1", friendlyName: names.trunkFriendlyName, domainName: "acalys-x.pstn.twilio.com",
        credentialListSids: ["CL1"], transferMode: "enable-all",
      },
      credentialList: { sid: "CL1", friendlyName: names.credentialListFriendlyName, usernames: ["acx-abc-g1", "acx-abc-g2"] },
    });
    const empty = await new TwilioSipTerminationAdapter(fakeClient({
      listTrunks: async () => [], listCredentialLists: async () => [],
    })).observe(names);
    expect(empty).toEqual({ trunk: null, credentialList: null });
  });

  it("refuses to pick a winner between two objects claiming one binding", async () => {
    const duplicateTrunks = fakeClient({
      listTrunks: async () => [
        { sid: "TK1", friendlyName: names.trunkFriendlyName, domainName: "a.pstn.twilio.com", transferMode: "enable-all" },
        { sid: "TK2", friendlyName: names.trunkFriendlyName, domainName: "b.pstn.twilio.com", transferMode: "enable-all" },
      ],
    });
    await expect(new TwilioSipTerminationAdapter(duplicateTrunks).observe(names)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    const duplicateLists = fakeClient({
      listCredentialLists: async () => [
        { sid: "CL1", friendlyName: names.credentialListFriendlyName },
        { sid: "CL2", friendlyName: names.credentialListFriendlyName },
      ],
    });
    await expect(new TwilioSipTerminationAdapter(duplicateLists).observe(names)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
  });

  it("removes a credential by username and treats already-absent objects as removed", async () => {
    const removed: string[] = [];
    const adapter = new TwilioSipTerminationAdapter(fakeClient({
      removeCredential: async (_list, sid) => { removed.push(sid); },
      removeTrunk: async () => { throw httpError(404); },
      removeCredentialList: async () => { throw httpError(404); },
    }));
    await adapter.removeCredential("CL1", "acx-abc-g1");
    expect(removed).toEqual(["CR1"]);
    await expect(adapter.deleteTrunk("TK1")).resolves.toBeUndefined();
    await expect(adapter.deleteCredentialList("CL1")).resolves.toBeUndefined();
  });

  it("never carries provider text and classifies by what someone would have to do", async () => {
    const refused = new TwilioSipTerminationAdapter(fakeClient({ createTrunk: async () => { throw httpError(403); } }));
    const error = await refused.createTrunk({ friendlyName: "x", domainName: "y", transferMode: "enable-all" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutboundTrunkRefusedError);
    expect((error as Error).message).not.toContain("provider said");
    const timedOut = new TwilioSipTerminationAdapter(fakeClient({ createCredentialList: async () => { throw new Error("socket hang up"); } }));
    await expect(timedOut.createCredentialList("x")).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
  });
});

describe("provider failure classification", () => {
  it.each([
    [undefined, OutboundTrunkUnavailableError],
    [408, OutboundTrunkUnavailableError],
    [429, OutboundTrunkUnavailableError],
    [503, OutboundTrunkUnavailableError],
    [404, OutboundTrunkObjectGoneError],
    [401, OutboundTrunkRefusedError],
    [409, OutboundTrunkRefusedError],
    [400, OutboundTrunkRefusedError],
  ])("maps status %s", (status, expected) => {
    const error = status === undefined ? new Error("timeout") : httpError(status);
    expect(classifyProviderFailure("carrier", error, "carrier_request_refused")).toBeInstanceOf(expected);
  });

  it("passes already-classified errors through unchanged", () => {
    const ambiguity = new OutboundTrunkAmbiguityError("x");
    expect(classifyProviderFailure("livekit", ambiguity, "code")).toBe(ambiguity);
    expect((classifyProviderFailure("livekit", httpError(403), "code") as OutboundTrunkRefusedError).code)
      .toBe("livekit_permission_denied");
  });
});
