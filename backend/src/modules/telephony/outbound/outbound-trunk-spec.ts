import { createHash, randomBytes } from "node:crypto";

/**
 * What Acalys wants to exist for one outbound SIP path, expressed as data.
 *
 * One OUTBOUND TRUNK BINDING joins a tenant's carrier account to one LiveKit project:
 *
 *   LiveKit outbound trunk  --SIP INVITE, digest auth-->  carrier termination endpoint  --> PSTN
 *
 * Both halves are owned by Acalys and live in accounts Acalys does not control -- the carrier
 * half in the CUSTOMER's carrier account, the media half in a LiveKit project -- so the same
 * rules as the inbound binding apply: everything is pure here, every remote object carries an
 * ownership claim so a crash between create and commit is recovered by adoption, and the
 * revision covers the credential by generation without ever hashing the secret.
 *
 * ## What is deliberately NOT here
 *
 * No phone number is associated with the carrier trunk. On Twilio, associating a number with an
 * Elastic SIP trunk re-routes that number's INBOUND calls to the trunk's origination URI instead
 * of its voice webhook, which would silently break every inbound call Acalys answers. Twilio
 * accepts any caller ID that is a number on the account (or a verified caller ID) for
 * termination, so association buys nothing and costs inbound.
 *
 * No IP allow-list. LiveKit Cloud does not publish a fixed SIP egress range, so the carrier
 * authenticates LiveKit by digest credentials, which Twilio requires at minimum anyway.
 */

export const OUTBOUND_TRUNK_PURPOSE = "outbound-telephony";

/** Twilio: friendly names are at most 64 characters; credential usernames at most 32. */
const CARRIER_FRIENDLY_NAME_MAX = 64;
const CARRIER_USERNAME_MAX = 32;

export type OutboundTrunkTransport = "tcp";
export type OutboundTrunkTransferMode = "enable-all" | "sip-only" | "disable-all";

export type OutboundTrunkDesiredSpec = {
  readonly carrier: {
    readonly provider: string;
    /** Exact ownership claim, recognised on adoption. */
    readonly trunkFriendlyName: string;
    /** Globally unique termination host, derived so an adopted trunk is recognisable. */
    readonly domainName: string;
    readonly credentialListFriendlyName: string;
    /** The credential the CURRENT generation authenticates with. */
    readonly credentialUsername: string;
    /**
     * Whether the carrier honours a SIP REFER from this trunk's calls: a transferCall Tool with
     * the `refer` verb hands the caller over this way. `enable-all` allows PSTN and SIP targets;
     * which targets a Call may actually reach is Acalys' transfer policy, decided before any
     * REFER is sent.
     */
    readonly transferMode: OutboundTrunkTransferMode;
  };
  readonly livekit: {
    readonly name: string;
    readonly metadata: string;
    /** The carrier termination host. */
    readonly address: string;
    readonly transport: OutboundTrunkTransport;
    /** Caller IDs this trunk may present, sorted and de-duplicated. */
    readonly numbers: readonly string[];
    readonly authUsername: string;
  };
  /** Advances on credential rotation, so the revision covers the secret without carrying it. */
  readonly secretGeneration: number;
};

export type OutboundTrunkSpecInput = {
  readonly bindingId: string;
  readonly provider: string;
  readonly callerNumbers: readonly string[];
  readonly secretGeneration: number;
};

function digest(label: string, bindingId: string): string {
  return createHash("sha256").update(`${label}:${bindingId}`, "utf8").digest("hex");
}

/** Acalys' claim on a LiveKit outbound trunk. Carries no secret and no customer identity. */
export function outboundTrunkOwnershipMetadata(bindingId: string): string {
  return JSON.stringify({ owner: "acalys", purpose: OUTBOUND_TRUNK_PURPOSE, bindingId });
}

/** Exact ownership check; a prefix or partial match is never ownership. */
export function ownsOutboundTrunkObject(metadata: string | undefined, bindingId: string): boolean {
  if (!metadata) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const record = parsed as Record<string, unknown>;
  return record.owner === "acalys" && record.purpose === OUTBOUND_TRUNK_PURPOSE && record.bindingId === bindingId;
}

export function carrierTrunkFriendlyName(bindingId: string): string {
  return `acalys-outbound:${bindingId}`.slice(0, CARRIER_FRIENDLY_NAME_MAX);
}

export function carrierCredentialListFriendlyName(bindingId: string): string {
  return `acalys-outbound-auth:${bindingId}`.slice(0, CARRIER_FRIENDLY_NAME_MAX);
}

/**
 * The termination host. Twilio domain names are unique across all of Twilio and may contain
 * only letters, digits and dashes, so the label is a digest of the binding rather than anything
 * that names a customer.
 */
export function carrierTerminationDomain(bindingId: string): string {
  return `acalys-${digest("acalys-outbound-domain", bindingId).slice(0, 24)}.pstn.twilio.com`;
}

/**
 * The SIP username for one credential generation.
 *
 * Generation-specific so a rotation can add the next credential BESIDE the current one, move
 * LiveKit onto it, and only then remove the old one -- no call ever dials with a credential
 * the carrier has already forgotten. Deterministic so an adopted credential is recognisable.
 */
export function outboundCredentialUsername(bindingId: string, generation: number): string {
  if (!Number.isInteger(generation) || generation < 1) throw new Error("Credential generation must be a positive integer.");
  const username = `acx-${digest("acalys-outbound-user", bindingId).slice(0, 12)}-g${generation}`;
  if (username.length > CARRIER_USERNAME_MAX) throw new Error("Outbound credential generation is too large.");
  return username;
}

/** Whether a carrier credential username is one this binding created, of any generation. */
export function ownedCredentialGeneration(username: string, bindingId: string): number | null {
  const prefix = `acx-${digest("acalys-outbound-user", bindingId).slice(0, 12)}-g`;
  if (!username.startsWith(prefix)) return null;
  const generation = username.slice(prefix.length);
  return /^[1-9][0-9]{0,8}$/.test(generation) ? Number(generation) : null;
}

export function livekitOutboundTrunkName(bindingId: string): string {
  return `acalys-outbound-${bindingId}`;
}

/**
 * A fresh SIP password satisfying Twilio's rule: at least 12 characters, a digit, and mixed
 * case. 144 random bits in hex, fenced by fixed characters that guarantee each class
 * regardless of what the random part happens to contain.
 */
export function newOutboundSipPassword(): string {
  return `A${randomBytes(18).toString("hex")}z9`;
}

export function isValidCarrierSipPassword(password: string): boolean {
  return password.length >= 12 && /[0-9]/.test(password) && /[a-z]/.test(password) && /[A-Z]/.test(password);
}

export function desiredOutboundTrunkSpec(input: OutboundTrunkSpecInput): OutboundTrunkDesiredSpec {
  const username = outboundCredentialUsername(input.bindingId, input.secretGeneration);
  const domainName = carrierTerminationDomain(input.bindingId);
  return {
    carrier: {
      provider: input.provider,
      trunkFriendlyName: carrierTrunkFriendlyName(input.bindingId),
      domainName,
      credentialListFriendlyName: carrierCredentialListFriendlyName(input.bindingId),
      credentialUsername: username,
      transferMode: "enable-all",
    },
    livekit: {
      name: livekitOutboundTrunkName(input.bindingId),
      metadata: outboundTrunkOwnershipMetadata(input.bindingId),
      address: domainName,
      transport: "tcp",
      numbers: [...new Set(input.callerNumbers)].sort(),
      authUsername: username,
    },
    secretGeneration: input.secretGeneration,
  };
}

/** What Acalys believes should exist, as a hash. No secret material; generation stands in. */
export function outboundTrunkSpecRevision(spec: OutboundTrunkDesiredSpec): string {
  const canonical = JSON.stringify([
    "telephony-outbound-trunk.v1",
    spec.carrier.provider,
    spec.carrier.trunkFriendlyName,
    spec.carrier.domainName,
    spec.carrier.credentialListFriendlyName,
    spec.carrier.credentialUsername,
    spec.carrier.transferMode,
    spec.livekit.name,
    spec.livekit.metadata,
    spec.livekit.address,
    spec.livekit.transport,
    [...spec.livekit.numbers],
    spec.livekit.authUsername,
    spec.secretGeneration,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** What a reconciliation pass read back from both providers. */
export type OutboundTrunkObservation = {
  readonly carrier: {
    readonly trunk: {
      readonly sid: string;
      readonly friendlyName: string;
      readonly domainName: string;
      /** Credential lists attached to the trunk, by sid. */
      readonly credentialListSids: readonly string[];
      readonly transferMode: string;
    } | null;
    readonly credentialList: {
      readonly sid: string;
      readonly friendlyName: string;
      readonly usernames: readonly string[];
    } | null;
  };
  readonly livekit: {
    readonly trunk: {
      readonly id: string;
      readonly name: string;
      readonly metadata: string;
      readonly address: string;
      readonly transport: string;
      readonly numbers: readonly string[];
      readonly authUsername: string;
    } | null;
  };
};

export type OutboundTrunkMismatch =
  | "carrier_trunk_absent"
  | "carrier_trunk_name"
  | "carrier_domain"
  | "carrier_transfer_mode"
  | "carrier_credential_list_absent"
  | "carrier_credential_list_name"
  | "carrier_credential_list_detached"
  | "carrier_credential_absent"
  | "livekit_trunk_absent"
  | "livekit_trunk_name"
  | "livekit_trunk_not_owned"
  | "livekit_address"
  | "livekit_transport"
  | "livekit_numbers"
  | "livekit_auth_username";

/**
 * Field-by-field comparison, returned as reasons rather than a boolean so a degraded binding
 * can say why. Stale credentials of earlier generations are NOT a mismatch here: they are
 * removed by the rotation step only after LiveKit has moved off them.
 */
export function outboundTrunkMismatches(
  spec: OutboundTrunkDesiredSpec,
  observation: OutboundTrunkObservation,
  bindingId: string,
): OutboundTrunkMismatch[] {
  const problems: OutboundTrunkMismatch[] = [];
  const trunk = observation.carrier.trunk;
  const list = observation.carrier.credentialList;
  if (!trunk) {
    problems.push("carrier_trunk_absent");
  } else {
    if (trunk.friendlyName !== spec.carrier.trunkFriendlyName) problems.push("carrier_trunk_name");
    if (trunk.domainName !== spec.carrier.domainName) problems.push("carrier_domain");
    if (trunk.transferMode !== spec.carrier.transferMode) problems.push("carrier_transfer_mode");
  }
  if (!list) {
    problems.push("carrier_credential_list_absent");
  } else {
    if (list.friendlyName !== spec.carrier.credentialListFriendlyName) problems.push("carrier_credential_list_name");
    if (!list.usernames.includes(spec.carrier.credentialUsername)) problems.push("carrier_credential_absent");
    if (trunk && !trunk.credentialListSids.includes(list.sid)) problems.push("carrier_credential_list_detached");
  }

  const livekit = observation.livekit.trunk;
  if (!livekit) {
    problems.push("livekit_trunk_absent");
    return problems;
  }
  if (livekit.name !== spec.livekit.name) problems.push("livekit_trunk_name");
  if (!ownsOutboundTrunkObject(livekit.metadata, bindingId)) problems.push("livekit_trunk_not_owned");
  if (livekit.address !== spec.livekit.address) problems.push("livekit_address");
  if (livekit.transport !== spec.livekit.transport) problems.push("livekit_transport");
  if (!sameSortedSet(livekit.numbers, spec.livekit.numbers)) problems.push("livekit_numbers");
  if (livekit.authUsername !== spec.livekit.authUsername) problems.push("livekit_auth_username");
  return problems;
}

function sameSortedSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
