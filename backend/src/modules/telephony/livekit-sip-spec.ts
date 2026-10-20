import { createHash, randomUUID } from "node:crypto";

/**
 * What Acalys wants to exist on a LiveKit project, expressed as data.
 *
 * Everything in this file is pure. Provisioning is a network conversation with retries, crash
 * windows and partial failures, and the only way to test what it CONVERGES ON is to separate
 * the description of the target from the act of reaching it. A mutation that changes the shape
 * -- a dispatch rule that stops naming its trunk, a room name derived from the caller -- has to
 * fail here, where a test can see it, rather than in a call nobody is watching.
 */

/**
 * The SIP destination username is the room name.
 *
 * LiveKit's `callee` dispatch rule sets `room = call.To.User` verbatim when no prefix is set
 * and randomisation is off. That is the whole mechanism by which Acalys gets a DETERMINISTIC
 * room it chose, rather than one LiveKit invented after the call arrived -- and it is why the
 * token has to survive a SIP URI unchanged.
 *
 * LiveKit documents this path as accepting alphanumerics and dashes. Acalys ids do not qualify
 * (`rts_01j...` carries an underscore), so the token is generated for this purpose rather than
 * borrowed from an identifier that happens to be handy.
 */
const ROOM_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A fresh room identity for one admitted call.
 *
 * A random UUID and nothing else. Room names reach LiveKit's logs, traces and dashboards, and
 * every derived alternative leaks: the caller's number identifies a person, the Assistant name
 * identifies a customer's product, an Acalys id identifies an account across calls. 122 bits of
 * randomness identifies only this call, and only to whoever already holds our database.
 */
export function newSipRoomToken(): string {
  return randomUUID();
}

/** Whether a value is a room token this system generated, rather than something derived. */
export function isSipRoomToken(value: string): boolean {
  return ROOM_TOKEN_PATTERN.test(value);
}

/**
 * The SIP auth username for one binding.
 *
 * Derived from the binding id so it is stable across reconciliation passes -- an adopted trunk
 * must present the same username the local row expects, or every pass would look like drift.
 * Lowercase alphanumerics and dashes only, because it travels in a SIP URI.
 */
export function sipBindingUsername(bindingId: string): string {
  const normalized = bindingId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `acalys-${normalized}`.slice(0, 64);
}

/**
 * Acalys' claim on a remote object.
 *
 * Written into the LiveKit object's `metadata` so a reconciliation pass can recognise a trunk
 * or rule it created but never got to record -- the crash-between-create-and-commit case.
 * Without it the only safe response to "I have no remote id" is to create another, and on a
 * project that permits exactly one wildcard trunk the second one breaks every inbound call.
 *
 * Carries no secret and no customer identity: it is read by whoever can read the project's
 * configuration.
 */
export function sipOwnershipMetadata(bindingId: string): string {
  return JSON.stringify({ owner: "acalys", purpose: "inbound-telephony", bindingId });
}

/** Whether a remote object's metadata is this binding's claim. Exact, not a prefix match. */
export function ownsSipObject(metadata: string | undefined, bindingId: string): boolean {
  if (!metadata) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const record = parsed as Record<string, unknown>;
  return record.owner === "acalys"
    && record.purpose === "inbound-telephony"
    && record.bindingId === bindingId;
}

export function sipTrunkName(bindingId: string): string {
  return `acalys-inbound-${bindingId}`;
}

export function sipDispatchRuleName(bindingId: string): string {
  return `acalys-dispatch-${bindingId}`;
}

/**
 * The configuration one binding wants on its LiveKit project.
 *
 * ## Why the trunk is a wildcard
 *
 * `numbers` is empty because the number a carrier dials into LiveKit is the per-call room
 * token, not the customer's phone number. LiveKit requires a wildcard trunk to carry either
 * authentication or an address allow-list; this carries both wherever the deployment names
 * carrier egress ranges.
 *
 * ## Why the dispatch rule is `callee` with no prefix and no randomisation
 *
 * Those three settings together are what make `room === To.User`. A prefix would rename every
 * room away from the token Acalys froze on the Call; randomisation would append a suffix
 * LiveKit chose, so the room the caller lands in would not be the room the worker was told to
 * join. An `individual` rule is worse still -- its room name is built from the CALLER's number.
 */
export type LiveKitSipDesiredSpec = {
  readonly trunk: {
    readonly name: string;
    readonly metadata: string;
    /** Empty: the called number is a per-call room token, so no trunk can enumerate it. */
    readonly numbers: readonly string[];
    readonly allowedAddresses: readonly string[];
    readonly authUsername: string;
  };
  readonly dispatchRule: {
    readonly name: string;
    readonly metadata: string;
    readonly type: "callee";
    /** Empty for room-token rules; `TRUNK_FIRST_ROOM_PREFIX` for trunk-first ones. */
    readonly roomPrefix: string;
    /** False for room-token rules (room === token); true for trunk-first (one room per call). */
    readonly randomize: boolean;
    /** Exactly one trunk. A rule with no trunk ids is a project-wide wildcard. */
    readonly trunkIds: readonly string[];
    /** Masks the caller's number in LiveKit participant identity and attributes. */
    readonly hidePhoneNumber: boolean;
    readonly agentName: string;
    readonly agentDeployment: string;
    /**
     * The agent job's metadata. Empty for room-token rules, whose room names the session; a
     * trunk-first rule names its address trunk here so the worker knows where to admit from.
     */
    readonly agentMetadata: string;
  };
  /** Advances on credential rotation, so the revision covers the secret without carrying it. */
  readonly secretGeneration: number;
};

export type LiveKitSipSpecInput = {
  readonly bindingId: string;
  readonly allowedAddresses: readonly string[];
  readonly agentName: string;
  readonly agentDeployment: string;
  readonly secretGeneration: number;
  readonly hidePhoneNumber?: boolean;
};

export function desiredSipSpec(input: LiveKitSipSpecInput): LiveKitSipDesiredSpec {
  const metadata = sipOwnershipMetadata(input.bindingId);
  return {
    trunk: {
      name: sipTrunkName(input.bindingId),
      metadata,
      numbers: [],
      // Sorted and de-duplicated so two orderings of the same allow-list are the same revision
      // rather than perpetual drift.
      allowedAddresses: [...new Set(input.allowedAddresses)].sort(),
      authUsername: sipBindingUsername(input.bindingId),
    },
    dispatchRule: {
      name: sipDispatchRuleName(input.bindingId),
      metadata,
      type: "callee",
      roomPrefix: "",
      randomize: false,
      trunkIds: [],
      hidePhoneNumber: input.hidePhoneNumber ?? true,
      agentName: input.agentName,
      agentDeployment: input.agentDeployment,
      agentMetadata: "",
    },
    secretGeneration: input.secretGeneration,
  };
}

/**
 * An address-trusted inbound trunk: the same shape as a binding's trunk and rule (a wildcard
 * trunk, a callee rule into the per-call rooms), with NO digest credential and the trusted
 * addresses as its allow-list. Its ownership claim is its own row id, so the binding's own
 * observation never mistakes it for a duplicate of the binding's trunk.
 */
export function desiredIpTrunkSpec(input: {
  ipTrunkId: string;
  allowedAddresses: readonly string[];
  agentName: string;
  agentDeployment: string;
  /** How calls on this trunk are admitted; see `SipAdmissionMode`. Defaults to room tokens. */
  admission?: SipAdmissionMode;
  /**
   * A digest the sender must also present, for a trunk trusting a customer's PBX (addresses AND
   * a credential). Empty for a carrier's published ranges, which authenticate by address alone.
   */
  authUsername?: string;
  /** Advances when that digest's password changes, so the revision covers it without holding it. */
  secretGeneration?: number;
}): LiveKitSipDesiredSpec {
  const base = desiredSipSpec({
    bindingId: input.ipTrunkId,
    allowedAddresses: input.allowedAddresses,
    agentName: input.agentName,
    agentDeployment: input.agentDeployment,
    secretGeneration: input.secretGeneration ?? 1,
  });
  const spec = { ...base, trunk: { ...base.trunk, authUsername: input.authUsername ?? "" } };
  if (input.admission !== "trunk_first") return spec;
  return {
    ...spec,
    dispatchRule: {
      ...spec.dispatchRule,
      // One room per call, named by LiveKit: the prefix marks it trunk-first, the dialled number
      // follows, and LiveKit's random suffix keeps two calls to one number apart.
      roomPrefix: TRUNK_FIRST_ROOM_PREFIX,
      randomize: true,
      // The caller's number is admission input here -- no carrier webhook carries it -- so the
      // rule must not mask it. It then appears in the SIP participant's identity and attributes.
      hidePhoneNumber: false,
      agentMetadata: trunkFirstJobMetadata(input.ipTrunkId),
    },
  };
}

/**
 * How calls reaching an address-trusted trunk are admitted.
 *
 * - `room_token`: the carrier was told, per call, to dial the room Acalys froze (Vobiz). The
 *   room name is the capability.
 * - `trunk_first`: the carrier sends every call to the same place (Exotel's destination URI, a
 *   customer's PBX), and the call is admitted from the SIP participant LiveKit placed, while it
 *   is still ringing.
 */
export type SipAdmissionMode = "room_token" | "trunk_first";

/** Every trunk-first room starts with this; `runtime_sessions_room_identity_chk` requires it. */
export const TRUNK_FIRST_ROOM_PREFIX = "acalys-tf-";

/** The agent job metadata a trunk-first rule dispatches with: which address trunk it is. */
export function trunkFirstJobMetadata(ipTrunkId: string): string {
  return JSON.stringify({ trunkFirst: ipTrunkId });
}

/**
 * What Acalys BELIEVES is on the provider, as a hash.
 *
 * Excludes the trunk id the rule is scoped to, on purpose: the id is assigned by LiveKit and is
 * not something Acalys can want in advance. Scoping is verified structurally instead, by
 * comparing the observed rule's `trunkIds` against the trunk actually adopted -- see
 * `sipObservationMatches`.
 *
 * No secret material. `secretGeneration` stands in for the credential, exactly as
 * `secretVersion` does in the LiveKit adapter cache key.
 */
export function sipSpecRevision(spec: LiveKitSipDesiredSpec): string {
  const canonical = JSON.stringify([
    "livekit-sip-binding.v1",
    spec.trunk.name,
    spec.trunk.metadata,
    [...spec.trunk.numbers],
    [...spec.trunk.allowedAddresses],
    spec.trunk.authUsername,
    spec.dispatchRule.name,
    spec.dispatchRule.metadata,
    spec.dispatchRule.type,
    spec.dispatchRule.roomPrefix,
    spec.dispatchRule.randomize,
    spec.dispatchRule.hidePhoneNumber,
    spec.dispatchRule.agentName,
    spec.dispatchRule.agentDeployment,
    spec.secretGeneration,
    // Appended only when set, so every room-token revision already recorded is unchanged.
    ...(spec.dispatchRule.agentMetadata === "" ? [] : [spec.dispatchRule.agentMetadata]),
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** What a reconciliation pass actually read back from LiveKit. */
export type LiveKitSipObservation = {
  readonly trunk: {
    readonly id: string;
    readonly name: string;
    readonly metadata: string;
    readonly numbers: readonly string[];
    readonly allowedAddresses: readonly string[];
    readonly authUsername: string;
  } | null;
  readonly dispatchRule: {
    readonly id: string;
    readonly name: string;
    readonly metadata: string;
    readonly type: string;
    readonly roomPrefix: string;
    readonly randomize: boolean;
    readonly trunkIds: readonly string[];
    readonly hidePhoneNumber: boolean;
    readonly agentName: string;
    readonly agentDeployment: string;
    readonly agentMetadata: string;
  } | null;
};

export type SipObservationMismatch =
  | "trunk_absent"
  | "trunk_name"
  | "trunk_not_owned"
  | "trunk_not_wildcard"
  | "trunk_allowed_addresses"
  | "trunk_auth_username"
  | "rule_absent"
  | "rule_name"
  | "rule_not_owned"
  | "rule_type"
  | "rule_room_prefix"
  | "rule_randomize"
  | "rule_trunk_scope"
  | "rule_hide_phone_number"
  | "rule_agent";

/**
 * Whether what exists matches what was wanted, field by field.
 *
 * Returns the mismatches rather than a boolean so a degraded binding can say WHY in a column an
 * operator reads. Each of these is a real failure mode with its own consequence:
 *
 * - `rule_trunk_scope` means the rule is not bound to this binding's trunk. An unscoped rule is
 *   a project-wide wildcard that would answer calls arriving on somebody else's trunk.
 * - `trunk_not_wildcard` means somebody put numbers on the trunk. Every call would then be
 *   filtered out, because the called number is a per-call token no list can contain.
 * - `rule_randomize` and `rule_room_prefix` both mean the room a caller lands in is no longer
 *   the room Acalys froze on the Call.
 */
export function sipObservationMismatches(
  spec: LiveKitSipDesiredSpec,
  observation: LiveKitSipObservation,
  bindingId: string,
): SipObservationMismatch[] {
  const problems: SipObservationMismatch[] = [];
  const trunk = observation.trunk;
  if (!trunk) {
    problems.push("trunk_absent");
  } else {
    if (trunk.name !== spec.trunk.name) problems.push("trunk_name");
    if (!ownsSipObject(trunk.metadata, bindingId)) problems.push("trunk_not_owned");
    if (trunk.numbers.length > 0) problems.push("trunk_not_wildcard");
    if (!sameSet(trunk.allowedAddresses, spec.trunk.allowedAddresses)) problems.push("trunk_allowed_addresses");
    if (trunk.authUsername !== spec.trunk.authUsername) problems.push("trunk_auth_username");
  }

  const rule = observation.dispatchRule;
  if (!rule) {
    problems.push("rule_absent");
    return problems;
  }
  if (rule.name !== spec.dispatchRule.name) problems.push("rule_name");
  if (!ownsSipObject(rule.metadata, bindingId)) problems.push("rule_not_owned");
  if (rule.type !== spec.dispatchRule.type) problems.push("rule_type");
  if (rule.roomPrefix !== spec.dispatchRule.roomPrefix) problems.push("rule_room_prefix");
  if (rule.randomize !== spec.dispatchRule.randomize) problems.push("rule_randomize");
  if (rule.hidePhoneNumber !== spec.dispatchRule.hidePhoneNumber) problems.push("rule_hide_phone_number");
  if (rule.agentName !== spec.dispatchRule.agentName
    || rule.agentDeployment !== spec.dispatchRule.agentDeployment
    || rule.agentMetadata !== spec.dispatchRule.agentMetadata) problems.push("rule_agent");
  // Scoped to EXACTLY this binding's trunk. A rule listing no trunks matches every trunk in the
  // project; a rule listing another trunk as well would answer calls this binding does not own.
  if (!trunk || rule.trunkIds.length !== 1 || rule.trunkIds[0] !== trunk.id) {
    problems.push("rule_trunk_scope");
  }
  return problems;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}
