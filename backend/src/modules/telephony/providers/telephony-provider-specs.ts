import type { z } from "zod";
import type { CountryCode } from "libphonenumber-js";
import {
  capabilityAvailable,
  TELEPHONY_CAPABILITIES,
  unavailableMatrix,
  type PhoneNumberRegistrationUnavailableReason,
  type TelephonyCapability,
  type TelephonyCapabilityMatrix,
  type TelephonyCapabilityState,
} from "./telephony-capabilities.js";
import {
  TwilioCredentialsV1Schema,
  TwilioLegacyEnvelopeSchema,
  type TwilioCredentials,
} from "./twilio/twilio-credentials.js";
import { PlivoCredentialsV1Schema, type PlivoCredentials } from "./plivo/plivo-credentials.js";
import { VOBIZ_AUTH_ID_PATTERN, VobizCredentialsV1Schema, type VobizCredentials } from "./vobiz/vobiz-credentials.js";
import { ExotelCredentialsV1Schema, type ExotelCredentials } from "./exotel/exotel-credentials.js";
import { CloudonixCredentialsV1Schema, type CloudonixCredentials } from "./cloudonix/cloudonix-credentials.js";
import { VonageCredentialsV1Schema, type VonageCredentials } from "./vonage/vonage-credentials.js";
import { AsteriskCredentialsV1Schema, type AsteriskCredentials } from "./asterisk/asterisk-credentials.js";
import {
  telnyxAccountIdentifier,
  TelnyxCredentialsV1Schema,
  type TelnyxCredentials,
} from "./telnyx/telnyx-credentials.js";

/**
 * The typed telephony provider registry: what each carrier is, how its credentials are shaped
 * and versioned, and exactly which operations this deployment can perform with it.
 *
 * Services ask this registry rather than comparing provider keys. Adapters that need an SDK are
 * bound separately in `telephony-provider-adapters.ts`, and tests hold the two together.
 */

export type TelephonyProviderCredentials =
  | TwilioCredentials
  | TelnyxCredentials
  | PlivoCredentials
  | VobizCredentials
  | ExotelCredentials
  | CloudonixCredentials
  | AsteriskCredentials
  | VonageCredentials;

/** Narrow a provider's credentials to its own shape; a mismatch is a wiring bug, so it throws. */
export function twilioCredentials(credentials: TelephonyProviderCredentials): TwilioCredentials {
  // Exotel's document also names an `accountSid`; only Twilio's pairs it with an `authToken`.
  if (!("accountSid" in credentials) || !("authToken" in credentials)) throw new Error("Expected Twilio credentials.");
  return credentials;
}

export function telnyxCredentials(credentials: TelephonyProviderCredentials): TelnyxCredentials {
  if (!("publicKey" in credentials)) throw new Error("Expected Telnyx credentials.");
  return credentials;
}

/**
 * Plivo and Vobiz credentials share field names; the Auth ID's shape tells them apart (Vobiz's
 * carries an underscore), and both schemas are strict patterns, so the two can never overlap.
 */
export function plivoCredentials(credentials: TelephonyProviderCredentials): PlivoCredentials {
  if (!("authId" in credentials) || VOBIZ_AUTH_ID_PATTERN.test(credentials.authId)) throw new Error("Expected Plivo credentials.");
  return credentials;
}

export function vobizCredentials(credentials: TelephonyProviderCredentials): VobizCredentials {
  if (!("authId" in credentials) || !VOBIZ_AUTH_ID_PATTERN.test(credentials.authId)) throw new Error("Expected Vobiz credentials.");
  return credentials;
}

export function exotelCredentials(credentials: TelephonyProviderCredentials): ExotelCredentials {
  if (!("apiToken" in credentials)) throw new Error("Expected Exotel credentials.");
  return credentials;
}

/** Cloudonix is the only document naming a `domain`. */
export function cloudonixCredentials(credentials: TelephonyProviderCredentials): CloudonixCredentials {
  if (!("domain" in credentials)) throw new Error("Expected Cloudonix credentials.");
  return credentials;
}

/** A PBX connection is the only document declaring its signalling addresses. */
export function asteriskCredentials(credentials: TelephonyProviderCredentials): AsteriskCredentials {
  if (!("signallingAddresses" in credentials)) throw new Error("Expected Asterisk credentials.");
  return credentials;
}

/** Vonage is the only document naming a `signatureSecret`. */
export function vonageCredentials(credentials: TelephonyProviderCredentials): VonageCredentials {
  if (!("signatureSecret" in credentials)) throw new Error("Expected Vonage credentials.");
  return credentials;
}

export type TelephonyCredentialSpec = {
  /** The version new and rotated credentials are written under. */
  readonly currentVersion: number;
  /** A reader per version ever written. Stored documents are parsed with their own version. */
  readonly versions: Readonly<Record<number, z.ZodType<TelephonyProviderCredentials>>>;
  /** Reader for pre-account per-number envelopes, for providers that ever had them. */
  readonly legacyPhoneNumberEnvelope?: z.ZodType<TelephonyProviderCredentials>;
  /** The carrier's own account identifier, compared against what a signed webhook claims. */
  readonly accountIdentifier: (credentials: TelephonyProviderCredentials) => string;
};

/**
 * The addresses a carrier sends SIP from, for carriers that cannot authenticate to LiveKit with
 * a digest credential. Published by the carrier and changed by it over time, so each list names
 * its source and the date it was read; certification re-checks it.
 */
export type CarrierSignallingAddresses = {
  readonly addresses: readonly string[];
  /**
   * How calls from these addresses are admitted. `room_token` (the default): the carrier was
   * told per call to dial a room Acalys froze. `trunk_first`: the carrier sends every call to
   * one place, and the call is admitted from the SIP participant LiveKit placed, still ringing.
   */
  readonly admission?: "room_token" | "trunk_first";
  /**
   * For trunk-first carriers: the country a number the carrier sends without a country code is
   * read in (ISO 3166 alpha-2). The INVITE is the only place a trunk-first call's numbers come
   * from, and carriers write them in national form.
   */
  readonly numberingRegion?: CountryCode;
  readonly source: string;
  readonly asOf: string;
};

export type TelephonyProviderSpec = {
  readonly key: string;
  readonly displayName: string;
  /** Present for carriers whose calls reach LiveKit trusted by address (no digest credential). */
  readonly inboundSignalling?: CarrierSignallingAddresses;
  /**
   * The customer routes calls to Acalys from their own system (a PBX's dialplan), so Acalys has
   * nothing to configure on the carrier side of a number: that half is ready by construction.
   */
  readonly routedByCustomer?: true;
  /** Present exactly when `carrierAccount` is available. */
  readonly credentials?: TelephonyCredentialSpec;
  readonly capabilities: TelephonyCapabilityMatrix;
};

const TWILIO: TelephonyProviderSpec = {
  key: "twilio",
  displayName: "Twilio",
  credentials: {
    currentVersion: 1,
    versions: { 1: TwilioCredentialsV1Schema },
    legacyPhoneNumberEnvelope: TwilioLegacyEnvelopeSchema,
    accountIdentifier: (credentials) => twilioCredentials(credentials).accountSid,
  },
  capabilities: {
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    webhookAuthentication: { status: "implemented" },
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    numberPurchase: { status: "unavailable", reasonCode: "not_implemented" },
    sipTermination: { status: "implemented" },
    sipUriRegistration: { status: "unavailable", reasonCode: "not_implemented" },
    sipTrunkRegistration: { status: "unavailable", reasonCode: "not_implemented" },
    inboundVoice: { status: "implemented" },
    // Placed through the outbound trunk (T2) by the durable dial (T3). Deployments still switch it on
    // with TELEPHONY_OUTBOUND_ENABLED; real-PSTN certification is recorded separately.
    outboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // Each of these stays unavailable until its own ledger checkpoint lands its adapter. Storing
    // an SMS flag is not an adapter.
    answeringMachineDetection: { status: "unavailable", reasonCode: "not_implemented" },
    // T5: in-band keypresses over the LiveKit leg; blind transfer by REFER (trunk transfer mode
    // reconciled, inbound REFERs answered by the signed refer route) or by dial; warm by dial.
    dtmf: { status: "implemented" },
    coldTransfer: { status: "implemented" },
    warmTransfer: { status: "implemented" },
    // T7 4a: send (Messages API), delivery reports and inbound texts on the number's SmsUrl,
    // platform opt-out before every send. SMS only; Twilio's own STOP/HELP replies stay on.
    sms: { status: "implemented" },
  },
};

/**
 * Telnyx, through a Call Control application Acalys configures in the customer's account (the
 * way Vapi's native import works); a customer-built SIP trunk is the separate BYO SIP track.
 * Capabilities turn on slice by slice as their adapters land.
 */
const TELNYX: TelephonyProviderSpec = {
  key: "telnyx",
  displayName: "Telnyx",
  credentials: {
    currentVersion: 1,
    versions: { 1: TelnyxCredentialsV1Schema },
    accountIdentifier: (credentials) => telnyxAccountIdentifier(telnyxCredentials(credentials)),
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    webhookAuthentication: { status: "implemented" },
    // Imported numbers are routed to the account's Call Control application; calls are admitted
    // from its signed events and connected by command. Real-PSTN certification is separate.
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // An outbound voice profile limited to the organization's allowed countries, with one
    // credential connection per credential generation; LiveKit dials sip.telnyx.com.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
    // SMS phase 3B: US texts through a messaging profile Acalys owns in the account (each sender
    // assigned to it and read back before it may send), Ed25519-signed inbound and delivery
    // webhooks, the platform consent ledger before every send. Proven against a fake Telnyx API.
    sms: { status: "implemented" },
  },
};

/**
 * Plivo, through an application Acalys owns in the customer's account (answer and hangup URLs),
 * answered with Plivo XML that dials the frozen LiveKit room with digest credentials -- the
 * Twilio model, with Telnyx's per-account application. Capabilities turn on slice by slice.
 */
const PLIVO: TelephonyProviderSpec = {
  key: "plivo",
  displayName: "Plivo",
  credentials: {
    currentVersion: 1,
    versions: { 1: PlivoCredentialsV1Schema },
    accountIdentifier: (credentials) => plivoCredentials(credentials).authId,
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    webhookAuthentication: { status: "implemented" },
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // Zentrunk outbound: a trunk-and-credential pair per generation; LiveKit dials its domain.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
};

/**
 * Vobiz, the India-first carrier: Plivo's application model on its own API, with two differences
 * that shape everything here. Its callback signature covers only the URL and a nonce -- never
 * the body -- so every fact a callback claims is confirmed against the API before Acalys acts on
 * it; and its `<Dial><User>` cannot present SIP credentials, so LiveKit trusts Vobiz's published
 * signalling addresses instead. Capabilities turn on slice by slice.
 */
const VOBIZ: TelephonyProviderSpec = {
  key: "vobiz",
  displayName: "Vobiz",
  credentials: {
    currentVersion: 1,
    versions: { 1: VobizCredentialsV1Schema },
    accountIdentifier: (credentials) => vobizCredentials(credentials).authId,
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    // URL-and-nonce signature, single-use nonces, and API confirmation of what the form claims.
    webhookAuthentication: { status: "implemented" },
    numberImport: { status: "implemented" },
    // An application per account; a number is ready only with the address-trusted trunk ready.
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // One owned trunk per binding and an account-scoped credential per generation; LiveKit
    // dials the trunk's own domain over UDP.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
  // Vobiz's `<Dial><User>` cannot present SIP credentials, so LiveKit trusts these addresses.
  inboundSignalling: {
    addresses: [
      "13.203.7.132", "65.2.100.211", "13.126.98.234", "13.235.11.131", "13.233.44.61",
      "3.111.255.163", "3.111.128.110", "43.204.64.203", "15.207.232.91", "35.154.133.28",
    ],
    source: "https://www.vobiz.ai/docs/concepts/ip-whitelisting",
    asOf: "2026-09-28",
  },
};

/**
 * Exotel, the Indian carrier, through Dynamic SIP Trunking. Its voice webhooks are unsigned, so
 * nothing Acalys admits rests on one: inbound calls arrive as SIP from Exotel's published
 * signalling addresses into LiveKit, and are admitted there (trunk-first), the way every Voice AI
 * platform Exotel documents connects it. Capabilities turn on slice by slice.
 */
const EXOTEL: TelephonyProviderSpec = {
  key: "exotel",
  displayName: "Exotel",
  credentials: {
    currentVersion: 1,
    versions: { 1: ExotelCredentialsV1Schema },
    accountIdentifier: (credentials) => exotelCredentials(credentials).accountSid,
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    // Imported ExoPhones are mapped to a SIP trunk Acalys owns, whose destination is the
    // organization's LiveKit SIP host; calls are admitted trunk-first. Exotel sends Acalys no
    // webhooks, so there is nothing to authenticate and no status callback to consume.
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    // A digest credential per generation on that same owned trunk (so its mapped ExoPhones are
    // the caller IDs); LiveKit dials Exotel's India digest edge. Mumbai-cluster accounts only.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
  // Exotel's inbound SIP comes from these, to the trunk's destination URI, with no credential.
  inboundSignalling: {
    addresses: ["35.154.174.161", "98.130.5.99", "129.154.231.198"],
    admission: "trunk_first",
    numberingRegion: "IN",
    source: "https://docs.exotel.com/dynamic-sip-trunking/network-and-firewall-configuration",
    asOf: "2026-09-29",
  },
};

/**
 * Cloudonix, through a CXML voice application Acalys owns on the customer's domain: Twilio's
 * model (an answer URL, a document that dials the frozen room with digest credentials), with
 * requests confirmed against Cloudonix's own session record because they carry no signature.
 * Capabilities turn on slice by slice.
 */
const CLOUDONIX: TelephonyProviderSpec = {
  key: "cloudonix",
  displayName: "Cloudonix",
  credentials: {
    currentVersion: 1,
    versions: { 1: CloudonixCredentialsV1Schema },
    accountIdentifier: (credentials) => cloudonixCredentials(credentials).domain,
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    // Requests are confirmed against Cloudonix's session record (they carry no signature).
    webhookAuthentication: { status: "implemented" },
    // DNIDs bound to the owned CXML application; answered by dialling the frozen room.
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // LiveKit dials the domain's auto alias with no credential, as Vapi and Retell do (the
    // owner's decision); the domain must allow border-to-border calls in Cloudonix's cockpit.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
};

/**
 * A customer's own Asterisk (or any SIP PBX), connected as a plain SIP trunk as Vapi, Retell and
 * LiveKit connect it -- no ARI media, which Acalys' single SIP media plane rejects. Inbound calls
 * reach LiveKit trunk-first from the PBX's declared addresses with its digest credential; outbound
 * calls go to the PBX's declared host. Capabilities turn on slice by slice.
 */
const ASTERISK: TelephonyProviderSpec = {
  key: "asterisk",
  displayName: "Asterisk",
  routedByCustomer: true,
  credentials: {
    currentVersion: 1,
    versions: { 1: AsteriskCredentialsV1Schema },
    accountIdentifier: (credentials) => asteriskCredentials(credentials).host,
  },
  capabilities: {
    ...unavailableMatrix("sip_trunk_adapter_unavailable"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    // Numbers the PBX sends to Acalys: an address-and-digest trunk per connection on LiveKit,
    // admitted trunk-first and only to that connection's registrations.
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    // LiveKit dials the connection's host with the digest the PBX expects, re-checking on every
    // pass that the host still resolves only to public addresses.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
};

/**
 * Vonage, through a Voice application Acalys owns on the customer's account (answer and event
 * URLs, signed callbacks) whose NCCO connects the call to the frozen LiveKit room; outbound calls
 * go through the customer's own Vonage SIP trunk. Capabilities turn on slice by slice.
 */
const VONAGE: TelephonyProviderSpec = {
  key: "vonage",
  displayName: "Vonage",
  credentials: {
    currentVersion: 1,
    versions: { 1: VonageCredentialsV1Schema },
    accountIdentifier: (credentials) => vonageCredentials(credentials).apiKey,
  },
  capabilities: {
    ...unavailableMatrix("carrier_adapter_not_certified"),
    carrierAccount: { status: "implemented" },
    credentialValidation: { status: "implemented" },
    // Signed callbacks: an HS256 JWT bound to the body by its payload hash.
    webhookAuthentication: { status: "implemented" },
    // Numbers are linked to the owned Voice application; calls are admitted at its answer URL and
    // connected by an NCCO to the frozen room. Real-PSTN certification is separate.
    numberImport: { status: "implemented" },
    numberProvisioning: { status: "implemented" },
    inboundVoice: { status: "implemented" },
    voiceStatusCallbacks: { status: "implemented" },
    // LiveKit dials the customer's own Vonage SIP trunk (created in Vonage's dashboard, which has
    // no API for it) with the digest the account declares.
    sipTermination: { status: "implemented" },
    outboundVoice: { status: "implemented" },
  },
  // NCCO `connect` cannot present a SIP credential, so LiveKit trusts these ranges. They are
  // Vonage's published "primary subnets", shared by every Vonage customer (the per-call room
  // token is the only gate), and read from a search snippet: the support article itself would not
  // load. Certification re-reads them from Vonage.
  inboundSignalling: {
    addresses: ["216.147.0.0/18", "168.100.64.0/18"],
    source: "https://api.support.vonage.com/hc/en-us/articles/360035471331",
    asOf: "2026-09-29",
  },
};

export const TELEPHONY_PROVIDERS: readonly TelephonyProviderSpec[] = [
  { key: "acalys", displayName: "Acalys", capabilities: unavailableMatrix("managed_number_adapter_unavailable") },
  { key: "acalys-sip", displayName: "Acalys SIP", capabilities: unavailableMatrix("sip_uri_adapter_unavailable") },
  TWILIO,
  VONAGE,
  EXOTEL,
  VOBIZ,
  CLOUDONIX,
  ASTERISK,
  TELNYX,
  PLIVO,
  { key: "byo-sip", displayName: "Bring Your Own SIP", capabilities: unavailableMatrix("sip_trunk_adapter_unavailable") },
];

const BY_KEY: ReadonlyMap<string, TelephonyProviderSpec> = new Map(
  TELEPHONY_PROVIDERS.map((spec) => [spec.key, spec]),
);

export function telephonyProviderSpec(providerKey: string): TelephonyProviderSpec | undefined {
  return BY_KEY.get(providerKey);
}

/** An unknown provider fails closed with the same reason the catalogue already reports. */
export function telephonyCapability(
  providerKey: string,
  capability: TelephonyCapability,
): TelephonyCapabilityState<string> {
  return telephonyProviderSpec(providerKey)?.capabilities[capability]
    ?? { status: "unavailable", reasonCode: "provider_not_registered" };
}

export function telephonySupports(providerKey: string, capability: TelephonyCapability): boolean {
  return capabilityAvailable(telephonyCapability(providerKey, capability));
}

export function providersSupporting(capability: TelephonyCapability): string[] {
  return TELEPHONY_PROVIDERS.filter((spec) => capabilityAvailable(spec.capabilities[capability])).map((spec) => spec.key);
}

/**
 * The persistent credential readers for a provider, independent from CURRENT availability.
 *
 * A provider may be disabled for new account operations while existing numbers still need its
 * historical reader for authenticated callbacks and teardown. Removing readers is therefore a
 * data-retirement migration, never a capability toggle.
 */
export function telephonyCredentialSpec(providerKey: string): TelephonyCredentialSpec | undefined {
  return telephonyProviderSpec(providerKey)?.credentials;
}

/**
 * Parse a stored credential document with the reader for the version it was written under.
 * Throws for an unknown provider or version: an unreadable document must fail closed, not be
 * reinterpreted by whichever schema happens to be current.
 */
export function parseTelephonyCredentials(
  providerKey: string,
  schemaVersion: number,
  document: unknown,
): TelephonyProviderCredentials {
  const reader = telephonyCredentialSpec(providerKey)?.versions[schemaVersion];
  if (!reader) throw new Error(`No telephony credential reader for ${providerKey} v${schemaVersion}.`);
  return reader.parse(document);
}

/** The public catalogue shape, derived here so the two can never disagree. */
export type PhoneNumberProviderCapabilities = {
  readonly registration:
    | { readonly available: true; readonly reasonCode: null }
    | { readonly available: false; readonly reasonCode: PhoneNumberRegistrationUnavailableReason };
  readonly inboundVoice: boolean;
  readonly outboundVoice: boolean;
  readonly sms: boolean;
};

export function phoneNumberCapabilitiesFor(providerKey: string): PhoneNumberProviderCapabilities {
  const spec = telephonyProviderSpec(providerKey);
  if (!spec) {
    return {
      registration: { available: false, reasonCode: "provider_not_registered" },
      inboundVoice: false,
      outboundVoice: false,
      sms: false,
    };
  }
  const numberImport = spec.capabilities.numberImport;
  return {
    registration: numberImport.status === "unavailable"
      ? { available: false, reasonCode: numberImport.reasonCode }
      : { available: true, reasonCode: null },
    inboundVoice: capabilityAvailable(spec.capabilities.inboundVoice),
    outboundVoice: capabilityAvailable(spec.capabilities.outboundVoice),
    sms: capabilityAvailable(spec.capabilities.sms),
  };
}

/** The operator-facing matrix, committed as docs/TELEPHONY_PROVIDER_CAPABILITY_MATRIX.md. */
export function renderTelephonyCapabilityMatrix(): string {
  const cell = (state: TelephonyCapabilityState<string>) =>
    state.status === "unavailable" ? `— \`${state.reasonCode}\`` : state.status;
  const header = ["Capability", ...TELEPHONY_PROVIDERS.map((spec) => spec.displayName)];
  const rows = TELEPHONY_CAPABILITIES.map((capability) => [
    `\`${capability}\``,
    ...TELEPHONY_PROVIDERS.map((spec) => cell(spec.capabilities[capability])),
  ]);
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [
    "# Telephony provider capability matrix",
    "",
    "Generated from `backend/src/modules/telephony/providers/telephony-provider-specs.ts` by",
    "`npm run telephony:matrix`. Do not edit by hand; a unit test fails when this file drifts.",
    "",
    "- `implemented`: an adapter exists and passed this branch's automated acceptance. An operator",
    "  may enable it. It is **not** a production-support claim.",
    "- `certified`: sandbox and real-PSTN certification passed; the registry records the evidence.",
    "- `—`: refused by the API and hidden by the dashboard, with the stable reason code shown.",
    "",
    line(header),
    line(header.map(() => "---")),
    ...rows.map(line),
    "",
  ].join("\n");
}
