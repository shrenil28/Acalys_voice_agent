import { describe, expect, it } from "vitest";
import { FakeExotel } from "../helpers/fake-exotel.js";
import { ExotelSipTerminationAdapter } from "../../src/modules/telephony/providers/exotel/exotel-sip-termination.adapter.js";
import {
  desiredOutboundTrunkSpec,
  EXOTEL_TERMINATION_ADDRESS,
  newOutboundSipPassword,
  outboundCredentialUsername,
  outboundCredentialUsernamePrefix,
  ownedCredentialGeneration,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";

const credentials = { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" } as const;
const BINDING = "lkout_01hzzzzzzzzzzzzzzzzzzzzzzz";

function setup() {
  const exotel = new FakeExotel(credentials.accountSid, credentials.apiKey, credentials.apiToken);
  exotel.trunks.set("trmum1", { trunk_sid: "trmum1", trunk_name: "acalys_abc123def", status: "active", domain_name: "acmeindia1.pstn.exotel.com" });
  return { exotel, port: new ExotelSipTerminationAdapter(credentials, { fetch: exotel.fetch }) };
}

describe("Exotel outbound spec", () => {
  it("dials Exotel's India digest edge on TCP 5070 with a letters-and-digits username and no transfer mode", () => {
    const spec = desiredOutboundTrunkSpec({ bindingId: BINDING, provider: "exotel", callerNumbers: ["+918047115777"], secretGeneration: 2 });
    expect(spec.livekit).toMatchObject({
      address: EXOTEL_TERMINATION_ADDRESS, transport: "tcp", numbers: ["+918047115777"], headers: {},
    });
    expect(EXOTEL_TERMINATION_ADDRESS).toBe("in.voip.exotel.com:5070");
    expect(spec.carrier).toMatchObject({ domainName: "in.voip.exotel.com", transferMode: null, destinations: null });
    expect(spec.carrier.credentialUsername).toMatch(/^acx[0-9a-f]{12}g2$/);
    expect(spec.carrier.credentialUsername).toBe(outboundCredentialUsername(BINDING, 2, "exotel"));
    expect(ownedCredentialGeneration(spec.carrier.credentialUsername, BINDING, "exotel")).toBe(2);
    expect(newOutboundSipPassword("exotel")).toMatch(/^A[0-9a-f]{36}z9$/);
  });
});

describe("Exotel digest credentials on the owned trunk", () => {
  it("creates, lists by owned prefix past the customer's own credentials, re-passwords and deletes", async () => {
    const { exotel, port } = setup();
    const prefix = outboundCredentialUsernamePrefix(BINDING, "exotel");
    const username = outboundCredentialUsername(BINDING, 1, "exotel");
    exotel.credentials.set("trmum1", Array.from({ length: 60 }, (_, index) => ({
      id: String(index), user_name: `pbx_user_${index}`, friendly_name: "their pbx", password: "theirs",
    })));

    const { id } = await port.createCredential("trmum1", { username, password: "first-password-A1", friendlyName: "acalys-outbound-g1" });
    expect(await port.listCredentials("trmum1", prefix)).toEqual([{ id, username }]);
    await port.setCredentialPassword("trmum1", id, "second-password-B2");
    expect(exotel.credentials.get("trmum1")!.find((entry) => entry.id === id)!.password).toBe("second-password-B2");
    await port.deleteCredential("trmum1", id);
    expect(await port.listCredentials("trmum1", prefix)).toEqual([]);
    // The customer's sixty credentials were listed past and never touched.
    expect(exotel.credentials.get("trmum1")).toHaveLength(60);
  });

  it("fails closed on a duplicate owned username, an unreadable page, a gone trunk and a refusal", async () => {
    const { exotel, port } = setup();
    const prefix = outboundCredentialUsernamePrefix(BINDING, "exotel");
    const username = outboundCredentialUsername(BINDING, 1, "exotel");
    exotel.credentials.set("trmum1", [
      { id: "1", user_name: username, friendly_name: "", password: "x" },
      { id: "2", user_name: username, friendly_name: "", password: "y" },
    ]);
    await expect(port.listCredentials("trmum1", prefix)).rejects.toBeInstanceOf(OutboundTrunkAmbiguityError);
    exotel.failures.set("GET /v2/accounts/acmeindia1/trunks/trmum1/credentials", 503);
    await expect(port.listCredentials("trmum1", prefix)).rejects.toBeInstanceOf(OutboundTrunkUnavailableError);
    await expect(port.listCredentials("trgone", prefix)).rejects.toBeInstanceOf(OutboundTrunkObjectGoneError);
    await expect(port.createCredential("trmum1", { username: "u", password: "p", friendlyName: "x".repeat(33) }))
      .rejects.toBeInstanceOf(OutboundTrunkRefusedError);
  });
});
