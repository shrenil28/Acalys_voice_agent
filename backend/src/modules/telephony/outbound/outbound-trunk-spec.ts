import { createHash, randomBytes, randomInt } from "node:crypto";
import { getCountries, getCountryCallingCode, type CountryCode } from "libphonenumber-js";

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

export type OutboundTrunkTransport = "tcp" | "udp" | "tls";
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
     * REFER is sent. Null for a carrier with no such trunk setting (Telnyx): REFER is refused
     * there before it is sent.
     */
    readonly transferMode: OutboundTrunkTransferMode | null;
    /**
     * Destinations the carrier itself will let this path call (ISO 3166 alpha-2), for a carrier
     * that enforces its own list (Telnyx's outbound voice profile). Derived from the
     * organization's allowed calling codes, so the carrier refuses what Acalys' policy refuses
     * even if Acalys' own check were bypassed. Null where the carrier has no per-path list.
     */
    readonly destinations: readonly string[] | null;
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
    /**
     * SIP headers every INVITE carries. Telnyx requires `X-Telnyx-Username` to pick the
     * credential connection that authenticates the call.
     */
    readonly headers: Readonly<Record<string, string>>;
  };
  /** Advances on credential rotation, so the revision covers the secret without carrying it. */
  readonly secretGeneration: number;
};

export type OutboundTrunkSpecInput = {
  readonly bindingId: string;
  readonly provider: string;
  readonly callerNumbers: readonly string[];
  readonly secretGeneration: number;
  /** The organization's allowed calling codes (without `+`), for carriers that enforce a list. */
  readonly allowedCountryCodes?: readonly string[];
};

/** Telnyx's SIP registrar: the address LiveKit dials for every Telnyx credential connection. */
export const TELNYX_TERMINATION_HOST = "sip.telnyx.com";

/**
 * Plivo gives every Zentrunk trunk its own `<id>.zt.plivo.com` domain, and a binding creates one
 * trunk per credential generation, so the address LiveKit dials is known only once the trunk
 * exists. The binding records this fixed marker; the Plivo pass resolves the real domain.
 */
export const PLIVO_TERMINATION_MARKER = "zt.plivo.com";

/**
 * Vobiz gives each trunk its own `<trunk_id>.sip.vobiz.ai` domain. A binding owns one trunk (its
 * credentials are account-scoped, so a rotation needs no new trunk), but its id -- and so the
 * address -- is known only once it exists. The binding records this marker; the Vobiz pass
 * resolves the real domain.
 */
export const VOBIZ_TERMINATION_MARKER = "sip.vobiz.ai";

/**
 * Exotel's edge for digest-authenticated SIP ("specifically used for SIP Auth"), in India. The
 * binding records the host; LiveKit dials it on TCP 5070, Exotel's documented non-TLS port. The
 * credential lives on the account's owned trunk, so no per-binding domain exists.
 */
export const EXOTEL_TERMINATION_HOST = "in.voip.exotel.com";
export const EXOTEL_TERMINATION_ADDRESS = `${EXOTEL_TERMINATION_HOST}:5070`;

/**
 * Cloudonix: LiveKit dials the domain's auto alias, `<alias>.sip.cloudonix.net`, as Vapi and
 * Retell do. It carries no SIP credential -- the alias itself admits the call, so it is treated
 * as a secret: resolved from Cloudonix on every pass, never stored by Acalys, never logged. The
 * binding records this marker.
 */
export const CLOUDONIX_TERMINATION_MARKER = "sip.cloudonix.net";

/**
 * A customer's PBX: LiveKit dials the connection's own host, port and transport with the digest
 * the PBX expects -- all declared on the account and applied per pass. The binding records this
 * marker, since the host is the customer's and may change with the connection.
 */
export const PBX_TERMINATION_MARKER = "customer-pbx";

/**
 * A customer's own Vonage SIP trunk: dialled at `<domain>.sip-<region>.vonage.com`, all declared
 * on the account and applied per pass, so the binding records this marker.
 */
export const VONAGE_TERMINATION_MARKER = "customer-vonage";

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
export function carrierTerminationDomain(bindingId: string, provider = "twilio"): string {
  if (provider === "telnyx") return TELNYX_TERMINATION_HOST;
  if (provider === "plivo") return PLIVO_TERMINATION_MARKER;
  if (provider === "vobiz") return VOBIZ_TERMINATION_MARKER;
  if (provider === "exotel") return EXOTEL_TERMINATION_HOST;
  if (provider === "cloudonix") return CLOUDONIX_TERMINATION_MARKER;
  if (provider === "asterisk") return PBX_TERMINATION_MARKER;
  if (provider === "vonage") return VONAGE_TERMINATION_MARKER;
  return `acalys-${digest("acalys-outbound-domain", bindingId).slice(0, 24)}.pstn.twilio.com`;
}

/** The credential connection one Telnyx credential generation lives in. */
export function telnyxCredentialConnectionName(bindingId: string, generation: number): string {
  return `acalys-outbound-auth:${bindingId}:g${generation}`;
}

/** The generation a Telnyx credential connection name belongs to, when this binding owns it. */
export function ownedTelnyxConnectionGeneration(name: string, bindingId: string): number | null {
  const prefix = `acalys-outbound-auth:${bindingId}:g`;
  if (!name.startsWith(prefix)) return null;
  const generation = name.slice(prefix.length);
  return /^[1-9][0-9]{0,8}$/.test(generation) ? Number(generation) : null;
}

/**
 * Every region an allowed calling code reaches, as ISO 3166 alpha-2 codes, sorted. Calling
 * code `1` reaches the whole North American Numbering Plan, not just the US.
 */
export function destinationsForCallingCodes(callingCodes: readonly string[]): string[] {
  const wanted = new Set(callingCodes);
  return getCountries()
    .filter((region: CountryCode) => wanted.has(getCountryCallingCode(region)))
    .sort();
}

/**
 * The SIP username for one credential generation.
 *
 * Generation-specific so a rotation can add the next credential BESIDE the current one, move
 * LiveKit onto it, and only then remove the old one -- no call ever dials with a credential
 * the carrier has already forgotten. Deterministic so an adopted credential is recognisable.
 */
export function outboundCredentialUsername(bindingId: string, generation: number, provider = "twilio"): string {
  if (!Number.isInteger(generation) || generation < 1) throw new Error("Credential generation must be a positive integer.");
  // Telnyx usernames are 4-32 letters and digits; Plivo's 5-20 letters and digits; Vobiz's
  // letters and digits, unique in the account (punctuation can be refused).
  const stem = digest("acalys-outbound-user", bindingId);
  const username = provider === "telnyx" || provider === "vobiz" || provider === "exotel"
    ? `acx${stem.slice(0, 12)}g${generation}`
    : provider === "plivo"
      ? `acx${stem.slice(0, 10)}g${generation}`
      : `acx-${stem.slice(0, 12)}-g${generation}`;
  if (provider === "plivo" && username.length > 20) throw new Error("Outbound credential generation is too large.");
  if (username.length > CARRIER_USERNAME_MAX) throw new Error("Outbound credential generation is too large.");
  return username;
}

/** What every generation's username for this binding begins with. */
export function outboundCredentialUsernamePrefix(bindingId: string, provider = "twilio"): string {
  const full = digest("acalys-outbound-user", bindingId);
  return provider === "telnyx" || provider === "vobiz" || provider === "exotel" ? `acx${full.slice(0, 12)}g` : provider === "plivo" ? `acx${full.slice(0, 10)}g` : `acx-${full.slice(0, 12)}-g`;
}

/** Whether a carrier credential username is one this binding created, of any generation. */
export function ownedCredentialGeneration(username: string, bindingId: string, provider = "twilio"): number | null {
  const prefix = outboundCredentialUsernamePrefix(bindingId, provider);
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
export function newOutboundSipPassword(provider = "twilio"): string {
  if (provider === "plivo") {
    // Plivo: 5-20 characters from letters, digits and ~!@#$%^&*()_+, at least one special.
    // Sixteen random base62 characters (~95 bits), fenced by one of each required class.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let random = "";
    for (let index = 0; index < 16; index += 1) random += alphabet[randomInt(alphabet.length)];
    return `A${random}z9!`;
  }
  return `A${randomBytes(18).toString("hex")}z9`;
}

/** A Telnyx/Twilio-style password check, extended with Plivo's own rule. */
export function isValidPlivoSipPassword(password: string): boolean {
  return password.length >= 5 && password.length <= 20
    && /^[A-Za-z0-9~!@#$%^&*()_+]+$/.test(password) && /[~!@#$%^&*()_+]/.test(password);
}

export function isValidCarrierSipPassword(password: string): boolean {
  return password.length >= 12 && /[0-9]/.test(password) && /[a-z]/.test(password) && /[A-Z]/.test(password);
}

export function desiredOutboundTrunkSpec(input: OutboundTrunkSpecInput): OutboundTrunkDesiredSpec {
  const telnyx = input.provider === "telnyx";
  const plivo = input.provider === "plivo";
  const vobiz = input.provider === "vobiz";
  const exotel = input.provider === "exotel";
  const cloudonix = input.provider === "cloudonix";
  // A trunk the customer owns and declared on the account: a PBX, or a Vonage SIP trunk.
  const pbx = input.provider === "asterisk" || input.provider === "vonage";
  const username = outboundCredentialUsername(input.bindingId, input.secretGeneration, input.provider);
  const domainName = carrierTerminationDomain(input.bindingId, input.provider);
  return {
    carrier: {
      provider: input.provider,
      trunkFriendlyName: carrierTrunkFriendlyName(input.bindingId),
      domainName,
      credentialListFriendlyName: carrierCredentialListFriendlyName(input.bindingId),
      credentialUsername: username,
      transferMode: telnyx || plivo || vobiz || exotel || cloudonix || pbx ? null : "enable-all",
      destinations: telnyx ? destinationsForCallingCodes(input.allowedCountryCodes ?? ["1"]) : null,
    },
    livekit: {
      name: livekitOutboundTrunkName(input.bindingId),
      metadata: outboundTrunkOwnershipMetadata(input.bindingId),
      // Plivo's is the current generation's trunk domain, Vobiz's the binding's trunk domain:
      // each resolved by its carrier's pass.
      // Cloudonix's is the domain's alias, resolved by the Cloudonix pass.
      address: plivo || vobiz || cloudonix || pbx ? "" : exotel ? EXOTEL_TERMINATION_ADDRESS : domainName,
      // Vobiz trunks listen on UDP (their default, not changeable through the API).
      transport: vobiz ? "udp" : "tcp",
      numbers: [...new Set(input.callerNumbers)].sort(),
      // Cloudonix admits the call by its alias, with no digest credential.
      // Cloudonix: none. A PBX: the connection's own username, applied by its pass.
      authUsername: cloudonix || pbx ? "" : username,
      headers: telnyx ? { "X-Telnyx-Username": username } : {},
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
    // Appended only when present, so the revision of every existing Twilio binding is unchanged.
    ...(spec.carrier.destinations ? [["destinations", [...spec.carrier.destinations]]] : []),
    ...(Object.keys(spec.livekit.headers).length > 0
      ? [["headers", Object.entries(spec.livekit.headers).sort(([a], [b]) => a.localeCompare(b))]]
      : []),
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
      readonly headers?: Readonly<Record<string, string>>;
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
  | "livekit_auth_username"
  | "livekit_headers"
  // Telnyx carrier half.
  | "carrier_profile_absent"
  | "carrier_profile_disabled"
  | "carrier_destinations"
  | "carrier_credential_username"
  | "carrier_credential_inactive"
  | "carrier_credential_inbound_open";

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
    if (spec.carrier.transferMode !== null && trunk.transferMode !== spec.carrier.transferMode) {
      problems.push("carrier_transfer_mode");
    }
  }
  if (!list) {
    problems.push("carrier_credential_list_absent");
  } else {
    if (list.friendlyName !== spec.carrier.credentialListFriendlyName) problems.push("carrier_credential_list_name");
    if (!list.usernames.includes(spec.carrier.credentialUsername)) problems.push("carrier_credential_absent");
    if (trunk && !trunk.credentialListSids.includes(list.sid)) problems.push("carrier_credential_list_detached");
  }

  return [...problems, ...livekitTrunkMismatches(spec, observation.livekit.trunk, bindingId)];
}

/** The LiveKit half, shared by every carrier. */
export function livekitTrunkMismatches(
  spec: OutboundTrunkDesiredSpec,
  livekit: OutboundTrunkObservation["livekit"]["trunk"],
  bindingId: string,
): OutboundTrunkMismatch[] {
  const problems: OutboundTrunkMismatch[] = [];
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
  if (!sameHeaders(livekit.headers ?? {}, spec.livekit.headers)) problems.push("livekit_headers");
  return problems;
}

/**
 * The Telnyx carrier half against the spec: the profile, and the CURRENT generation's
 * credential connection. Connections of older generations are not a mismatch; they are retired
 * only after LiveKit has moved off them.
 */
export function telnyxTerminationMismatches(
  spec: OutboundTrunkDesiredSpec,
  bindingId: string,
  generation: number,
  profile: { id: string; destinations: readonly string[]; enabled: boolean } | null,
  credentials: ReadonlyArray<{ name: string; userName: string; profileId: string | null; active: boolean; sipUriCalling: string }>,
): OutboundTrunkMismatch[] {
  const problems: OutboundTrunkMismatch[] = [];
  if (!profile) {
    problems.push("carrier_profile_absent");
  } else {
    if (!profile.enabled) problems.push("carrier_profile_disabled");
    if (!sameSortedSet(profile.destinations, spec.carrier.destinations ?? [])) problems.push("carrier_destinations");
  }
  const current = credentials.find((entry) => entry.name === telnyxCredentialConnectionName(bindingId, generation));
  if (!current) {
    problems.push("carrier_credential_absent");
  } else {
    if (current.userName !== spec.carrier.credentialUsername) problems.push("carrier_credential_username");
    if (!profile || current.profileId !== profile.id) problems.push("carrier_credential_list_detached");
    if (!current.active) problems.push("carrier_credential_inactive");
    if (current.sipUriCalling !== "disabled") problems.push("carrier_credential_inbound_open");
  }
  return problems;
}

function sameHeaders(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const a = Object.entries(left).sort(([x], [y]) => x.localeCompare(y));
  const b = Object.entries(right).sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameSortedSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
