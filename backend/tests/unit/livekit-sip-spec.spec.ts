import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  desiredIpTrunkSpec, desiredSipSpec, isSipRoomToken, newSipRoomToken, ownsSipObject, sipBindingUsername,
  sipObservationMismatches, sipOwnershipMetadata, sipSpecRevision, TRUNK_FIRST_ROOM_PREFIX,
  type LiveKitSipObservation,
} from "../../src/modules/telephony/livekit-sip-spec.js";
import {
  parseSipAllowedAddresses, parseSipEndpointHosts, resolveSipEndpointHost,
} from "../../src/modules/telephony/livekit-sip-endpoint.js";

/**
 * The shape of the SIP configuration Acalys provisions, and why each part of it is load-bearing.
 *
 * Every assertion here corresponds to a way an inbound call silently stops working. A trunk
 * that stops being a wildcard filters out every call, because the number LiveKit sees is a
 * per-call token no list can contain. A dispatch rule that loses its trunk scoping becomes a
 * project-wide wildcard answering somebody else's calls. A rule that gains a prefix or
 * randomisation names a room the worker was never told to join. None of those produce an
 * error; they produce a caller who hears nothing.
 */

const BINDING = "lksip_01hzzzzzzzzzzzzzzzzzzzzzzz";

const spec = (overrides: Partial<Parameters<typeof desiredSipSpec>[0]> = {}) => desiredSipSpec({
  bindingId: BINDING,
  allowedAddresses: [],
  agentName: "acalys-web-runtime",
  agentDeployment: "",
  secretGeneration: 1,
  ...overrides,
});

const observationOf = (
  base = spec(),
  trunkOverrides: Partial<NonNullable<LiveKitSipObservation["trunk"]>> = {},
  ruleOverrides: Partial<NonNullable<LiveKitSipObservation["dispatchRule"]>> = {},
): LiveKitSipObservation => {
  const trunk = {
    id: "ST_trunk1",
    name: base.trunk.name,
    metadata: base.trunk.metadata,
    numbers: [] as string[],
    allowedAddresses: [...base.trunk.allowedAddresses],
    authUsername: base.trunk.authUsername,
    ...trunkOverrides,
  };
  return {
    trunk,
    dispatchRule: {
      id: "SDR_rule1",
      name: base.dispatchRule.name,
      metadata: base.dispatchRule.metadata,
      type: "callee",
      roomPrefix: base.dispatchRule.roomPrefix,
      randomize: base.dispatchRule.randomize,
      trunkIds: [trunk.id],
      hidePhoneNumber: base.dispatchRule.hidePhoneNumber,
      agentName: base.dispatchRule.agentName,
      agentDeployment: base.dispatchRule.agentDeployment,
      agentMetadata: base.dispatchRule.agentMetadata,
      ...ruleOverrides,
    },
  };
};

describe("the configuration Acalys wants on a LiveKit project", () => {
  it("asks for a wildcard trunk, because the called number is a per-call token", () => {
    // LiveKit matches an inbound trunk on the called number. Acalys puts the room token there,
    // so no list of numbers can ever contain it -- a trunk that named numbers would filter out
    // every call it was created to accept.
    expect(spec().trunk.numbers).toEqual([]);
  });

  it("asks for a callee rule with no prefix and no randomisation", () => {
    // These three together are the whole mechanism: LiveKit sets `room = To.User` verbatim
    // only under exactly this combination. A prefix or a random suffix would put the caller in
    // a room whose name Acalys did not choose and cannot have frozen on the Call.
    const rule = spec().dispatchRule;
    expect(rule.type).toBe("callee");
    expect(rule.roomPrefix).toBe("");
    expect(rule.randomize).toBe(false);
  });

  it("masks the caller's number in LiveKit's own participant record", () => {
    // Room names are not the only place a phone number leaks. Without this, LiveKit writes the
    // caller's E.164 into participant identity and attributes, where it reaches logs and
    // traces that have nothing to do with the call's content.
    expect(spec().dispatchRule.hidePhoneNumber).toBe(true);
  });

  it("sorts and de-duplicates the address allow-list so ordering is not drift", () => {
    const a = spec({ allowedAddresses: ["10.0.0.2", "10.0.0.1", "10.0.0.1"] });
    const b = spec({ allowedAddresses: ["10.0.0.1", "10.0.0.2"] });
    expect(a.trunk.allowedAddresses).toEqual(["10.0.0.1", "10.0.0.2"]);
    expect(sipSpecRevision(a)).toBe(sipSpecRevision(b));
  });
});

describe("the revision that decides whether a binding is converged", () => {
  it("changes when the credential generation advances, without carrying the credential", () => {
    // The password itself must never enter a hash that is stored in a column. Advancing a
    // generation counter is what lets a rotation invalidate `observed_revision` anyway.
    const before = sipSpecRevision(spec({ secretGeneration: 1 }));
    const after = sipSpecRevision(spec({ secretGeneration: 2 }));
    expect(before).not.toBe(after);
  });

  it("changes when the agent the rule dispatches changes", () => {
    expect(sipSpecRevision(spec({ agentName: "acalys-web-runtime" })))
      .not.toBe(sipSpecRevision(spec({ agentName: "somebody-elses-agent" })));
  });

  it("is stable for the same desired shape", () => {
    expect(sipSpecRevision(spec())).toBe(sipSpecRevision(spec()));
  });
});

describe("recognising the objects Acalys owns", () => {
  it("claims an object only for the exact binding named in its metadata", () => {
    // This is what makes recovery from a crash between create and commit possible. Matching
    // loosely would let one binding adopt another's trunk and delete it during repair.
    expect(ownsSipObject(sipOwnershipMetadata(BINDING), BINDING)).toBe(true);
    expect(ownsSipObject(sipOwnershipMetadata("lksip_other"), BINDING)).toBe(false);
  });

  it("refuses metadata that is absent, unparseable, or somebody else's", () => {
    expect(ownsSipObject(undefined, BINDING)).toBe(false);
    expect(ownsSipObject("", BINDING)).toBe(false);
    expect(ownsSipObject("not json", BINDING)).toBe(false);
    expect(ownsSipObject(JSON.stringify({ bindingId: BINDING }), BINDING)).toBe(false);
    expect(ownsSipObject(JSON.stringify({ owner: "someone", purpose: "inbound-telephony", bindingId: BINDING }), BINDING)).toBe(false);
  });

  it("derives a SIP-safe username the trunk can present", () => {
    // It travels in a SIP URI, and the database refuses anything else.
    expect(sipBindingUsername(BINDING)).toMatch(/^[a-z0-9-]{8,64}$/);
    expect(sipBindingUsername(BINDING)).toBe(sipBindingUsername(BINDING));
  });
});

describe("detecting drift on the provider", () => {
  it("accepts a project that matches the desired shape", () => {
    expect(sipObservationMismatches(spec(), observationOf(), BINDING)).toEqual([]);
  });

  it("rejects a dispatch rule that is not scoped to this binding's trunk", () => {
    // An unscoped rule matches every trunk in the project. On a shared project that means it
    // would answer calls arriving on another tenant's trunk.
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { trunkIds: [] }), BINDING))
      .toContain("rule_trunk_scope");
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { trunkIds: ["ST_someone_else"] }), BINDING))
      .toContain("rule_trunk_scope");
    // Scoped to ours AND to another. Still wrong: the rule answers calls this binding does not own.
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { trunkIds: ["ST_trunk1", "ST_other"] }), BINDING))
      .toContain("rule_trunk_scope");
  });

  it("rejects a trunk that has stopped being a wildcard", () => {
    expect(sipObservationMismatches(spec(), observationOf(spec(), { numbers: ["+14155550100"] }), BINDING))
      .toContain("trunk_not_wildcard");
  });

  it("rejects a rule whose room name would come from the caller", () => {
    // An `individual` rule builds the room name from the CALLER's phone number: a room the
    // worker was never told to join, and a person's number in LiveKit's logs.
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { type: "individual" }), BINDING))
      .toContain("rule_type");
  });

  it("rejects a rule that would rename or randomise the room", () => {
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { roomPrefix: "acalys" }), BINDING))
      .toContain("rule_room_prefix");
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { randomize: true }), BINDING))
      .toContain("rule_randomize");
  });

  it("rejects a rule that dispatches a different agent", () => {
    expect(sipObservationMismatches(spec(), observationOf(spec(), {}, { agentName: "other" }), BINDING))
      .toContain("rule_agent");
  });

  it("rejects objects that are absent", () => {
    expect(sipObservationMismatches(spec(), { trunk: null, dispatchRule: null }, BINDING))
      .toEqual(["trunk_absent", "rule_absent"]);
    // No trunk means no rule can be correctly scoped, so the scope problem is reported too --
    // it is not masked by the absence.
    expect(sipObservationMismatches(spec(), { ...observationOf(), trunk: null }, BINDING))
      .toEqual(expect.arrayContaining(["trunk_absent", "rule_trunk_scope"]));
  });

  it("rejects an object that is not ours even when its shape is right", () => {
    expect(sipObservationMismatches(
      spec(), observationOf(spec(), { metadata: sipOwnershipMetadata("lksip_other") }), BINDING,
    )).toContain("trunk_not_owned");
  });
});

describe("the room token a call is carried in", () => {
  it("is opaque, SIP-safe, and different every time", () => {
    const first = newSipRoomToken();
    const second = newSipRoomToken();
    expect(first).not.toBe(second);
    expect(isSipRoomToken(first)).toBe(true);
    // LiveKit documents this path as accepting alphanumerics and dashes. An Acalys id would
    // not survive it -- `rts_01j...` carries an underscore.
    expect(first).toMatch(/^[0-9a-f-]+$/);
  });

  it("refuses anything derived rather than generated", () => {
    // Every one of these identifies a person or a customer, and room names reach LiveKit's
    // logs and traces. The check is what makes "no PII in a room name" testable.
    for (const derived of [
      "+919876543210", "14155550100", "caller@example.com", "Support Assistant",
      "rts_01hzzzzzzzzzzzzzzzzzzzzzzz", "call_01hzzzzzzzzzzzzzzzzzzzzzzz",
    ]) {
      expect(isSipRoomToken(derived), derived).toBe(false);
    }
  });
});

describe("where a carrier sends the INVITE", () => {
  it("prefers an explicit mapping over any derivation", () => {
    const configured = parseSipEndpointHosts("wss://self.hosted.example=sip.self.hosted.example");
    expect(resolveSipEndpointHost("wss://self.hosted.example", configured))
      .toEqual({ kind: "resolved", host: "sip.self.hosted.example", origin: "configured" });
  });

  it("matches a mapping written with a trailing slash", () => {
    // Otherwise an operator configures the host correctly and provisioning reports it missing.
    const configured = parseSipEndpointHosts("wss://acme.livekit.cloud/=sip.acme.example");
    expect(resolveSipEndpointHost("wss://acme.livekit.cloud", configured).kind).toBe("resolved");
  });

  it("derives the LiveKit Cloud host, and nothing else", () => {
    expect(resolveSipEndpointHost("wss://acme-abc123.livekit.cloud", new Map()))
      .toEqual({ kind: "resolved", host: "acme-abc123.sip.livekit.cloud", origin: "derived" });
    // A self-hosted project has no such rule. Guessing would hand a carrier a hostname that
    // does not answer, and the only symptom is a caller hearing nothing.
    expect(resolveSipEndpointHost("wss://livekit.internal.example", new Map()).kind).toBe("unknown");
    expect(resolveSipEndpointHost("", new Map()).kind).toBe("unknown");
  });

  it("does not derive a second time from a host that is already a SIP endpoint", () => {
    expect(resolveSipEndpointHost("wss://acme.sip.livekit.cloud", new Map()).kind).toBe("unknown");
  });

  it("ignores malformed mapping entries rather than accepting a bad host", () => {
    const configured = parseSipEndpointHosts("nonsense,wss://a.example=,=sip.b.example,wss://c.example=sip c");
    expect(configured.size).toBe(0);
  });

  it("reads the address allow-list as a sorted set", () => {
    expect(parseSipAllowedAddresses(" 10.0.0.2 , 10.0.0.1,10.0.0.1 ,")).toEqual(["10.0.0.1", "10.0.0.2"]);
    expect(parseSipAllowedAddresses("")).toEqual([]);
  });
});

describe("trunk-first address trunks", () => {
  const IP_TRUNK = "lksipip_01hzzzzzzzzzzzzzzzzzzzzzzz";
  const ipSpec = (admission?: "room_token" | "trunk_first") => desiredIpTrunkSpec({
    ipTrunkId: IP_TRUNK,
    allowedAddresses: ["35.154.174.161", "98.130.5.99"],
    agentName: "acalys-web-runtime",
    agentDeployment: "",
    ...(admission ? { admission } : {}),
  });

  it("makes one prefixed, randomised room per call, keeps the caller's number, and names the trunk to the job", () => {
    const rule = ipSpec("trunk_first").dispatchRule;
    expect(rule).toMatchObject({
      type: "callee",
      roomPrefix: TRUNK_FIRST_ROOM_PREFIX,
      randomize: true,
      hidePhoneNumber: false,
      agentMetadata: JSON.stringify({ trunkFirst: IP_TRUNK }),
    });
    expect(ipSpec("trunk_first").trunk).toMatchObject({ numbers: [], authUsername: "" });
    // A room-token address trunk is exactly what it was.
    expect(ipSpec()).toEqual(ipSpec("room_token"));
    expect(ipSpec().dispatchRule).toMatchObject({ roomPrefix: "", randomize: false, hidePhoneNumber: true, agentMetadata: "" });
  });

  it("leaves every room-token revision already recorded byte-identical", () => {
    for (const current of [spec(), ipSpec()]) {
      const legacy = createHash("sha256").update(JSON.stringify([
        "livekit-sip-binding.v1",
        current.trunk.name, current.trunk.metadata, [...current.trunk.numbers], [...current.trunk.allowedAddresses],
        current.trunk.authUsername, current.dispatchRule.name, current.dispatchRule.metadata, current.dispatchRule.type,
        current.dispatchRule.roomPrefix, current.dispatchRule.randomize, current.dispatchRule.hidePhoneNumber,
        current.dispatchRule.agentName, current.dispatchRule.agentDeployment, current.secretGeneration,
      ]), "utf8").digest("hex");
      expect(sipSpecRevision(current)).toBe(legacy);
    }
    expect(sipSpecRevision(ipSpec("trunk_first"))).not.toBe(sipSpecRevision(ipSpec()));
  });

  it("reports a rule that lost its prefix, randomisation, caller number or job metadata as drift", () => {
    const wanted = ipSpec("trunk_first");
    const observed = (overrides: Partial<NonNullable<LiveKitSipObservation["dispatchRule"]>>) =>
      sipObservationMismatches(wanted, observationOf(wanted, {}, overrides), IP_TRUNK);
    expect(observed({})).toEqual([]);
    expect(observed({ roomPrefix: "" })).toContain("rule_room_prefix");
    expect(observed({ randomize: false })).toContain("rule_randomize");
    expect(observed({ hidePhoneNumber: true })).toContain("rule_hide_phone_number");
    expect(observed({ agentMetadata: "" })).toContain("rule_agent");
    expect(observed({ agentMetadata: JSON.stringify({ trunkFirst: "lksipip_other" }) })).toContain("rule_agent");
  });
});

describe("a trunk trusting a customer's PBX", () => {
  it("demands its digest as well as its addresses, and moves its revision when the password rotates", () => {
    const pbx = (secretGeneration: number) => desiredIpTrunkSpec({
      ipTrunkId: "lkip_pbx", allowedAddresses: ["203.0.114.10"], agentName: "a", agentDeployment: "",
      admission: "trunk_first", authUsername: "acalys-in", secretGeneration,
    });
    expect(pbx(1).trunk).toMatchObject({ authUsername: "acalys-in", allowedAddresses: ["203.0.114.10"] });
    expect(sipSpecRevision(pbx(2))).not.toBe(sipSpecRevision(pbx(1)));
    expect(JSON.stringify(pbx(1))).not.toMatch(/password/i);
  });
});
