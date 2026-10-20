/** Phone endpoint metadata returned by the dashboard API. Provider secrets are request-only. */

export type PhoneNumberProvider =
  | "acalys"
  | "acalys-sip"
  | "twilio"
  | "exotel"
  | "vobiz"
  | "plivo"
  | "vonage"
  | "telnyx"
  | "cloudonix"
  | "asterisk"
  | "byo-sip";

export type PhoneNumberDraft = {
  provider: PhoneNumberProvider;
  /** E.164 number, or the SIP URI for the two SIP-backed providers. */
  number: string;
  label: string;
  /** SMS on or off; whether it can be turned on is the number's `smsCapability`. */
  smsEnabled: boolean;
};

/**
 * What answers a number when it rings.
 *
 * A tagged union, matching the API and the database's mutual-exclusion constraint. Two
 * nullable ids would let the dashboard hold "both", and something would then have to decide
 * which wins at the moment a real call is arriving.
 */
export type PhoneNumberInboundTarget =
  | { kind: "none" }
  | { kind: "assistant"; assistantId: string }
  | { kind: "squad"; squadId: string };

/** One header sent with this number's server requests. */
export type PhoneNumberServerHeader = { name: string; value: string };

/**
 * Where Acalys reports on calls to this number.
 *
 * `headers[].value` is WRITE-ONLY: a read always returns "", because the stored value is
 * encrypted and never echoed. Sending a blank value back therefore means "keep the stored
 * one" -- which is what lets an unrelated save avoid destroying a working credential.
 */
export type PhoneNumberServer = {
  url: string;
  timeoutSeconds: number;
  credentialId: string | null;
  headers: PhoneNumberServerHeader[];
  /** Acalys runtime message types this server receives, e.g. `runtime.tool.calls.requested`. */
  messages: string[];
  networkPolicy: { staticEgressEnabled: boolean };
};

/** Subscribing to this makes a number's server the last destination for Function Tool calls. */
export const TOOL_CALLS_RUNTIME_MESSAGE = "runtime.tool.calls.requested";

/**
 * A number's one named state, derived by the server from its records. `releasing` and
 * `release_blocked` numbers are removed ones still being detached from the carrier; they are
 * listed only when asked for by name.
 */
export type PhoneNumberLifecycle =
  | "connecting" | "active" | "action_required" | "failing"
  | "releasing" | "release_blocked" | "released" | "unmanaged";

/** Why an unfinished release has not completed; `retryable` false means it waits for the owner. */
export type PhoneNumberRelease = { failureCode: string; retryable: boolean };

export type AcalysPhoneNumber = PhoneNumberDraft & {
  id: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  status: "legacy" | "requires_setup";
  inboundTarget: PhoneNumberInboundTarget;
  /** E.164, or "" when an unanswerable call should be refused rather than transferred. */
  fallbackDestination: string;
  server: PhoneNumberServer;
  hasProviderCredentials: boolean;
  /**
   * Whether the CARRIER will actually deliver this number's calls to Acalys.
   *
   * A different question from `status`, which says whether Acalys holds the number's
   * credentials. A number can be fully registered and still unreachable because its voice
   * webhook names a previous vendor -- and that failure is invisible from the customer's side:
   * no request arrives, nothing logs, and the only symptom is a phone that does not ring.
   */
  telephony: PhoneNumberTelephonyState;
  lifecycle: PhoneNumberLifecycle;
  release: PhoneNumberRelease | null;
  /**
   * What SMS can do on this number, from its provider, country and sender class. The dashboard
   * reads this, never the provider name. Absent from an older API, which the dashboard treats as
   * "cannot be turned on".
   */
  smsCapability?: PhoneNumberSmsCapability | null;
};

export type PhoneNumberSmsCapability = {
  available: boolean;
  inbound: boolean;
  outbound: boolean;
  deliveryReceipts: boolean;
  country: string | null;
  senderClass: "long_code" | "10dlc" | "toll_free" | "short_code" | "alphanumeric" | "dlt_header" | "unknown";
  registrationType: "none" | "a2p_10dlc" | "toll_free_verification" | "short_code" | "india_dlt" | "unknown";
  /** fake_tested: proven against a fake of the provider's API, not yet on the live network. */
  certification: "untested" | "fake_tested" | "live_verified";
};

export type PhoneNumberTelephonyStatus =
  | "not_provisioned"
  | "pending"
  | "ready"
  | "requires_setup"
  | "failed";

export type PhoneNumberTelephonyState = {
  status: PhoneNumberTelephonyStatus;
  /** Acalys' own closed vocabulary. Never carrier text, which can quote a request. */
  failureCode: string | null;
  /**
   * What the customer puts in their own system for a carrier that delivers calls as SIP: the
   * Acalys SIP host, and the SID of the trunk Acalys owns in their carrier account. Identifiers,
   * never secrets. Absent from an older server.
   */
  routing?: { sipHost: string | null; trunkSid: string | null };
};

/**
 * A partial update. Every field is optional and none is defaulted, so omitting one leaves the
 * stored value alone rather than resetting it.
 */
export type PhoneNumberPatch = {
  label?: string;
  smsEnabled?: boolean;
  inboundTarget?: PhoneNumberInboundTarget;
  fallbackDestination?: string;
  server?: Partial<Omit<PhoneNumberServer, "networkPolicy">> & {
    networkPolicy?: Partial<PhoneNumberServer["networkPolicy"]>;
  };
};

/** Request-only secrets. Never place these fields in browser storage. */
export type PhoneNumberImport =
  | { provider: "twilio"; number: string; label: string; smsEnabled: boolean; accountSid: string; authToken: string }
  | { provider: "telnyx"; number: string; label: string; smsEnabled: boolean; apiKey: string; publicKey: string }
  /** A carrier whose credential fields are declared in CARRIER_CREDENTIAL_FIELDS. */
  | { provider: CredentialFieldCarrier; number: string; label: string; smsEnabled: boolean; [field: string]: string | boolean | number | string[] };

/** Carriers imported through declared credential fields rather than a hand-written form. */
export type CredentialFieldCarrier = "plivo" | "vobiz" | "exotel" | "cloudonix" | "asterisk" | "vonage";
