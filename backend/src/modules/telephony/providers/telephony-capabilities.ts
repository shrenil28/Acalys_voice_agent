/**
 * The telephony capability vocabulary. Pure data, no SDKs: the provider catalogue derives its
 * public phone matrix from this, and it must not drag carrier clients into every importer.
 */

export const TELEPHONY_CAPABILITIES = [
  /** Tenant-owned, versioned, encrypted carrier account credentials. */
  "carrierAccount",
  /** Live, side-effect-free verification of those credentials against the carrier. */
  "credentialValidation",
  /** Signed provider webhooks authenticated and parsed into normalized carrier events. */
  "webhookAuthentication",
  /** Registering a number the customer already holds at the carrier. */
  "numberImport",
  /** Pointing the carrier's number configuration at Acalys, and removing it again. */
  "numberProvisioning",
  /** Searching, purchasing and releasing numbers through Acalys. */
  "numberPurchase",
  /**
   * Carrier-side SIP termination Acalys can provision in the tenant's carrier account, so a
   * LiveKit outbound trunk can reach the PSTN. The control plane only; dialing is `outboundVoice`.
   */
  "sipTermination",
  /** Registering a provider-hosted SIP URI as a call ingress or egress identity. */
  "sipUriRegistration",
  /** Registering a customer or carrier SIP trunk. */
  "sipTrunkRegistration",
  "inboundVoice",
  "outboundVoice",
  /** Authenticated carrier call-status callbacks reconciled into Call history. */
  "voiceStatusCallbacks",
  "answeringMachineDetection",
  "dtmf",
  "coldTransfer",
  "warmTransfer",
  "sms",
] as const;

export type TelephonyCapability = typeof TELEPHONY_CAPABILITIES[number];

/** Public, stable codes the catalogue already reports for phone-number registration. */
export type PhoneNumberRegistrationUnavailableReason =
  | "managed_number_adapter_unavailable"
  | "sip_uri_adapter_unavailable"
  | "carrier_adapter_not_certified"
  | "sip_trunk_adapter_unavailable"
  | "provider_not_registered";

export type TelephonyUnavailableReason =
  | PhoneNumberRegistrationUnavailableReason
  /** Planned on the telephony ledger; no adapter exists yet. */
  | "not_implemented";

/**
 * How far one capability has come for one provider.
 *
 * `implemented` means an adapter exists and has passed this branch's automated acceptance --
 * enough for an operator to enable it. It is NOT a production claim. `certified` is reserved for
 * a capability that has passed sandbox and real-PSTN certification, and must say where that
 * evidence lives. Both are "available" to the API; only `certified` may be called supported.
 */
export type TelephonyCapabilityState<Reason extends string = TelephonyUnavailableReason> =
  | { readonly status: "unavailable"; readonly reasonCode: Reason }
  | { readonly status: "implemented" }
  | { readonly status: "certified"; readonly evidence: string };

export type TelephonyCapabilityMatrix = {
  readonly [Capability in TelephonyCapability]: TelephonyCapabilityState<
    Capability extends "numberImport" ? PhoneNumberRegistrationUnavailableReason : TelephonyUnavailableReason
  >;
};

/**
 * What each capability cannot exist without.
 *
 * Checked for every provider by test, so a matrix cannot advertise, say, transfer on a provider
 * that cannot carry a call at all. An `anyOf` group needs one member; `allOf` needs every one.
 */
export const TELEPHONY_CAPABILITY_REQUIREMENTS: {
  readonly [Capability in TelephonyCapability]: {
    readonly allOf?: readonly TelephonyCapability[];
    readonly anyOf?: readonly TelephonyCapability[];
  };
} = {
  carrierAccount: {},
  credentialValidation: { allOf: ["carrierAccount"] },
  webhookAuthentication: { allOf: ["carrierAccount"] },
  numberImport: { allOf: ["carrierAccount"] },
  // A managed-number product may purchase under Acalys' platform account, so neither purchase
  // nor the resulting voice path implies a tenant-owned carrier account.
  numberProvisioning: { anyOf: ["numberImport", "numberPurchase"] },
  numberPurchase: {},
  sipTermination: { allOf: ["carrierAccount"] },
  sipUriRegistration: {},
  sipTrunkRegistration: {},
  inboundVoice: { anyOf: ["numberImport", "numberPurchase", "sipUriRegistration", "sipTrunkRegistration"] },
  outboundVoice: { anyOf: ["numberImport", "numberPurchase", "sipUriRegistration", "sipTrunkRegistration"] },
  voiceStatusCallbacks: {
    allOf: ["webhookAuthentication"],
    anyOf: ["inboundVoice", "outboundVoice"],
  },
  answeringMachineDetection: { allOf: ["outboundVoice"] },
  dtmf: { anyOf: ["inboundVoice", "outboundVoice"] },
  coldTransfer: { anyOf: ["inboundVoice", "outboundVoice"] },
  warmTransfer: { allOf: ["outboundVoice"] },
  sms: { anyOf: ["numberImport", "numberPurchase"] },
};

export function capabilityAvailable(state: TelephonyCapabilityState<string>): boolean {
  return state.status !== "unavailable";
}

/** Every capability refused for one shared reason. */
export function unavailableMatrix(numberImportReason: PhoneNumberRegistrationUnavailableReason): TelephonyCapabilityMatrix {
  const refused = { status: "unavailable", reasonCode: "not_implemented" } as const;
  return {
    carrierAccount: refused,
    credentialValidation: refused,
    webhookAuthentication: refused,
    numberImport: { status: "unavailable", reasonCode: numberImportReason },
    numberProvisioning: refused,
    numberPurchase: refused,
    sipTermination: refused,
    sipUriRegistration: refused,
    sipTrunkRegistration: refused,
    inboundVoice: refused,
    outboundVoice: refused,
    voiceStatusCallbacks: refused,
    answeringMachineDetection: refused,
    dtmf: refused,
    coldTransfer: refused,
    warmTransfer: refused,
    sms: refused,
  };
}
