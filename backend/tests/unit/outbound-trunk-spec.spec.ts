import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  carrierCredentialListFriendlyName,
  carrierTerminationDomain,
  carrierTrunkFriendlyName,
  desiredOutboundTrunkSpec,
  isValidCarrierSipPassword,
  newOutboundSipPassword,
  outboundCredentialUsername,
  outboundTrunkMismatches,
  outboundTrunkSpecRevision,
  ownedCredentialGeneration,
  ownsOutboundTrunkObject,
  destinationsForCallingCodes,
  ownedTelnyxConnectionGeneration,
  telnyxCredentialConnectionName,
  telnyxTerminationMismatches,
  TELNYX_TERMINATION_HOST,
  type OutboundTrunkObservation,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { outboundTrunkSecretAad } from "../../src/modules/telephony/outbound/outbound-trunk-aad.js";
import { encryptedDomain } from "../../src/common/crypto/encrypted-domain-registry.js";

const bindingId = "lkout_01k0example0000000000000000";
const input = { bindingId, provider: "twilio", callerNumbers: ["+14155550102", "+14155550101", "+14155550101"], secretGeneration: 1 };

function converged(spec = desiredOutboundTrunkSpec(input)): OutboundTrunkObservation {
  return {
    carrier: {
      trunk: {
        sid: "TK1", friendlyName: spec.carrier.trunkFriendlyName, domainName: spec.carrier.domainName,
        credentialListSids: ["CL1"], transferMode: "enable-all",
      },
      credentialList: {
        sid: "CL1", friendlyName: spec.carrier.credentialListFriendlyName, usernames: [spec.carrier.credentialUsername],
      },
    },
    livekit: {
      trunk: {
        id: "ST_1", name: spec.livekit.name, metadata: spec.livekit.metadata, address: spec.livekit.address,
        transport: spec.livekit.transport, numbers: [...spec.livekit.numbers], authUsername: spec.livekit.authUsername,
      },
    },
  };
}

describe("outbound trunk desired state", () => {
  it("fits every carrier limit and matches the database's domain rule", () => {
    const longId = `lkout_${"x".repeat(80)}`;
    expect(carrierTrunkFriendlyName(longId).length).toBeLessThanOrEqual(64);
    expect(carrierCredentialListFriendlyName(longId).length).toBeLessThanOrEqual(64);
    expect(carrierTerminationDomain(bindingId)).toMatch(/^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$/);
    expect(carrierTerminationDomain(bindingId)).toBe(carrierTerminationDomain(bindingId));
    expect(carrierTerminationDomain(bindingId)).not.toBe(carrierTerminationDomain(`${bindingId}x`));
    expect(outboundCredentialUsername(bindingId, 999_999_999).length).toBeLessThanOrEqual(32);
    expect(() => outboundCredentialUsername(bindingId, 0)).toThrow();
  });

  it("recognises only its own credential generations and its own LiveKit trunk", () => {
    expect(ownedCredentialGeneration(outboundCredentialUsername(bindingId, 7), bindingId)).toBe(7);
    expect(ownedCredentialGeneration(outboundCredentialUsername(`${bindingId}x`, 7), bindingId)).toBeNull();
    expect(ownedCredentialGeneration(`${outboundCredentialUsername(bindingId, 7)}0x`, bindingId)).toBeNull();
    expect(ownedCredentialGeneration("customer-user", bindingId)).toBeNull();
    const spec = desiredOutboundTrunkSpec(input);
    expect(ownsOutboundTrunkObject(spec.livekit.metadata, bindingId)).toBe(true);
    expect(ownsOutboundTrunkObject(spec.livekit.metadata, `${bindingId}x`)).toBe(false);
    expect(ownsOutboundTrunkObject(JSON.stringify({ owner: "acalys", purpose: "inbound-telephony", bindingId }), bindingId)).toBe(false);
    expect(ownsOutboundTrunkObject("not json", bindingId)).toBe(false);
  });

  it("generates passwords the carrier accepts and never repeats them", () => {
    const seen = new Set<string>();
    for (let index = 0; index < 500; index += 1) {
      const password = newOutboundSipPassword();
      expect(isValidCarrierSipPassword(password)).toBe(true);
      seen.add(password);
    }
    expect(seen.size).toBe(500);
    expect(isValidCarrierSipPassword("alllowercase123")).toBe(false);
    expect(isValidCarrierSipPassword("Short1a")).toBe(false);
  });

  it("covers generation and caller IDs in the revision, independent of ordering", () => {
    const base = outboundTrunkSpecRevision(desiredOutboundTrunkSpec(input));
    expect(outboundTrunkSpecRevision(desiredOutboundTrunkSpec({ ...input, callerNumbers: ["+14155550101", "+14155550102"] })))
      .toBe(base);
    expect(outboundTrunkSpecRevision(desiredOutboundTrunkSpec({ ...input, secretGeneration: 2 }))).not.toBe(base);
    expect(outboundTrunkSpecRevision(desiredOutboundTrunkSpec({ ...input, callerNumbers: ["+14155550101"] }))).not.toBe(base);
    const spec = desiredOutboundTrunkSpec(input);
    expect(spec.livekit.numbers).toEqual(["+14155550101", "+14155550102"]);
    expect(spec.livekit.authUsername).toBe(spec.carrier.credentialUsername);
    expect(spec.livekit.address).toBe(spec.carrier.domainName);
  });

  it("reports each drift by name and tolerates superseded credentials awaiting cleanup", () => {
    const spec = desiredOutboundTrunkSpec(input);
    expect(outboundTrunkMismatches(spec, converged(spec), bindingId)).toEqual([]);
    const withOld = converged(spec);
    expect(outboundTrunkMismatches(spec, {
      ...withOld,
      carrier: { ...withOld.carrier, credentialList: { ...withOld.carrier.credentialList!, usernames: [
        outboundCredentialUsername(bindingId, 0 + 1), "someone-else",
      ] } },
    }, bindingId)).toEqual([]);

    const drifted = converged(spec);
    expect(outboundTrunkMismatches(spec, {
      carrier: {
        trunk: { ...drifted.carrier.trunk!, domainName: "other.pstn.twilio.com", credentialListSids: [], transferMode: "disable-all" },
        credentialList: { ...drifted.carrier.credentialList!, usernames: [] },
      },
      livekit: {
        trunk: {
          ...drifted.livekit.trunk!, metadata: "{}", address: "evil.example", transport: "udp",
          numbers: ["+19999999999"], authUsername: "other",
        },
      },
    }, bindingId).sort()).toEqual([
      "carrier_credential_absent", "carrier_credential_list_detached", "carrier_domain", "carrier_transfer_mode",
      "livekit_address", "livekit_auth_username", "livekit_numbers", "livekit_transport", "livekit_trunk_not_owned",
    ].sort());
    expect(outboundTrunkMismatches(spec, {
      carrier: { trunk: null, credentialList: null }, livekit: { trunk: null },
    }, bindingId)).toEqual(["carrier_trunk_absent", "carrier_credential_list_absent", "livekit_trunk_absent"]);
  });

  it("registers the SIP password as a tenant- and binding-bound rotation domain", () => {
    const domain = encryptedDomain("telephony_outbound_trunk_sip_password");
    expect(domain.table).toBe("telephony_outbound_trunk_bindings");
    expect(domain.nullable).toBe(true);
    expect(domain.aad({ org_id: "org_a", id: bindingId })).toBe(outboundTrunkSecretAad("org_a", bindingId));
    expect(outboundTrunkSecretAad("org_a", bindingId)).not.toBe(outboundTrunkSecretAad("org_b", bindingId));
  });
});

describe("Telnyx outbound desired state", () => {
  const telnyx = { ...input, provider: "telnyx", allowedCountryCodes: ["1", "44"] };

  it("keeps an existing Twilio binding's revision exactly as it was", () => {
    // The canonical form before Telnyx: extra fields are appended only when present.
    const spec = desiredOutboundTrunkSpec(input);
    const legacy = createHash("sha256").update(JSON.stringify([
      "telephony-outbound-trunk.v1", spec.carrier.provider, spec.carrier.trunkFriendlyName, spec.carrier.domainName,
      spec.carrier.credentialListFriendlyName, spec.carrier.credentialUsername, spec.carrier.transferMode,
      spec.livekit.name, spec.livekit.metadata, spec.livekit.address, spec.livekit.transport, [...spec.livekit.numbers],
      spec.livekit.authUsername, spec.secretGeneration,
    ]), "utf8").digest("hex");
    expect(outboundTrunkSpecRevision(spec)).toBe(legacy);
    expect(spec.carrier.destinations).toBeNull();
    expect(spec.livekit.headers).toEqual({});
  });

  it("dials Telnyx's registrar with an alphanumeric username it names in a header", () => {
    const spec = desiredOutboundTrunkSpec(telnyx);
    expect(spec.carrier.domainName).toBe(TELNYX_TERMINATION_HOST);
    expect(spec.livekit.address).toBe("sip.telnyx.com");
    expect(spec.carrier.transferMode).toBeNull();
    for (const generation of [1, 42, 999_999_999]) {
      expect(outboundCredentialUsername(bindingId, generation, "telnyx")).toMatch(/^[A-Za-z0-9]{4,32}$/);
    }
    expect(spec.carrier.credentialUsername).toBe(outboundCredentialUsername(bindingId, 1, "telnyx"));
    expect(spec.livekit.headers).toEqual({ "X-Telnyx-Username": spec.carrier.credentialUsername });
    expect(ownedCredentialGeneration(spec.carrier.credentialUsername, bindingId, "telnyx")).toBe(1);
    expect(ownedCredentialGeneration(spec.carrier.credentialUsername, `${bindingId}x`, "telnyx")).toBeNull();
  });

  it("lets Telnyx call exactly the regions the organization's calling codes reach", () => {
    const nanp = destinationsForCallingCodes(["1"]);
    expect(nanp).toContain("US");
    expect(nanp).toContain("CA");
    expect(nanp).toContain("JM");
    expect(nanp).not.toContain("GB");
    expect(destinationsForCallingCodes(["44"])).toEqual(["GB", "GG", "IM", "JE"]);
    expect(desiredOutboundTrunkSpec(telnyx).carrier.destinations).toEqual(destinationsForCallingCodes(["1", "44"]));
    // A policy change is a spec change.
    expect(outboundTrunkSpecRevision(desiredOutboundTrunkSpec(telnyx)))
      .not.toBe(outboundTrunkSpecRevision(desiredOutboundTrunkSpec({ ...telnyx, allowedCountryCodes: ["1"] })));
  });

  it("names one credential connection per generation and reports each Telnyx drift", () => {
    const spec = desiredOutboundTrunkSpec(telnyx);
    const name = telnyxCredentialConnectionName(bindingId, 1);
    expect(ownedTelnyxConnectionGeneration(name, bindingId)).toBe(1);
    expect(ownedTelnyxConnectionGeneration(telnyxCredentialConnectionName(bindingId, 7), bindingId)).toBe(7);
    expect(ownedTelnyxConnectionGeneration(name, `${bindingId}x`)).toBeNull();
    const profile = { id: "p1", destinations: [...spec.carrier.destinations!], enabled: true };
    const current = { name, userName: spec.carrier.credentialUsername, profileId: "p1", active: true, sipUriCalling: "disabled" };
    expect(telnyxTerminationMismatches(spec, bindingId, 1, profile, [current])).toEqual([]);
    // An older generation awaiting retirement is not drift.
    expect(telnyxTerminationMismatches(spec, bindingId, 2, profile, [current])).toEqual(["carrier_credential_absent"]);
    expect(telnyxTerminationMismatches(spec, bindingId, 1, null, [])).toEqual(["carrier_profile_absent", "carrier_credential_absent"]);
    expect(telnyxTerminationMismatches(spec, bindingId, 1, { ...profile, enabled: false, destinations: ["US"] }, [{
      ...current, profileId: "other", active: false, sipUriCalling: "unrestricted", userName: "someoneelse",
    }])).toEqual([
      "carrier_profile_disabled", "carrier_destinations", "carrier_credential_username",
      "carrier_credential_list_detached", "carrier_credential_inactive", "carrier_credential_inbound_open",
    ]);
  });
});
