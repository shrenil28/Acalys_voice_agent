import {
  CARRIER_CREDENTIAL_FIELDS,
  credentialFieldValue,
  type CarrierCredentialField,
} from "./phone-number-providers";

/**
 * The fields of a carrier account's credential document, for replacing it. Replacement is
 * whole -- Acalys never shows a stored secret, so nothing can be kept from the old document --
 * and every field is entered again.
 *
 * Twilio and Telnyx have hand-written import forms, so their fields are declared here; every
 * other carrier reuses the fields its import form already declares. A field with `optionalGroup`
 * belongs to an optional nested object (Vonage's outbound SIP trunk): it is sent only when every
 * field of the group is filled, and refused when the group is half-filled.
 */
export type AccountCredentialField = CarrierCredentialField & { optionalGroup?: string };

const TWILIO: AccountCredentialField[] = [
  { key: "accountSid", label: "Account SID", placeholder: "AC…", hint: "From the Twilio console." },
  { key: "authToken", label: "Auth Token", placeholder: "Enter Auth Token", secret: true },
];

const TELNYX: AccountCredentialField[] = [
  { key: "apiKey", label: "API Key", placeholder: "KEY…", secret: true, hint: "A Telnyx API v2 key." },
  { key: "publicKey", label: "Public Key", placeholder: "Enter Public Key", hint: "Keys & Credentials → Public Key in the Telnyx portal. It verifies Telnyx's signed events." },
];

/** Vonage creates SIP trunks only in its dashboard, so the customer makes one and declares it here. */
const VONAGE_SIP_TRUNK: AccountCredentialField[] = [
  {
    key: "domain", label: "SIP Trunk Domain", placeholder: "acme-voice", optionalGroup: "sipTrunk",
    hint: "Optional, for outbound calls. Create a SIP trunk in Vonage (Build → Voice → SIP) with a digest credential and attach your number as its caller ID, then enter its domain name here.",
  },
  {
    key: "region", label: "SIP Trunk Region", placeholder: "Select region", optionalGroup: "sipTrunk",
    options: [{ value: "us", label: "Americas (sip-us)" }, { value: "eu", label: "Europe (sip-eu)" }, { value: "ap", label: "Asia Pacific (sip-ap)" }],
  },
  { key: "username", label: "SIP Trunk Username", placeholder: "acme.trunk", optionalGroup: "sipTrunk" },
  {
    key: "password", label: "SIP Trunk Password", placeholder: "12–64 characters", secret: true, optionalGroup: "sipTrunk",
    hint: "The trunk's digest password, with a digit, a lower-case and an upper-case letter.",
  },
];

export function accountCredentialFields(provider: string): AccountCredentialField[] | null {
  if (provider === "twilio") return TWILIO;
  if (provider === "telnyx") return TELNYX;
  if (Object.hasOwn(CARRIER_CREDENTIAL_FIELDS, provider)) {
    const declared = CARRIER_CREDENTIAL_FIELDS[provider as keyof typeof CARRIER_CREDENTIAL_FIELDS];
    return provider === "vonage" ? [...declared, ...VONAGE_SIP_TRUNK] : declared;
  }
  return null;
}

/** The form's state key for a field: a group's fields are namespaced so they cannot collide. */
export function accountFieldId(field: AccountCredentialField): string {
  return field.optionalGroup ? `${field.optionalGroup}.${field.key}` : field.key;
}

export type BuiltCredentials =
  | { ok: true; credentials: Record<string, unknown> }
  | { ok: false; message: string };

/** The credential document to send, or what is missing. Values are never echoed into a message. */
export function buildAccountCredentials(provider: string, values: Readonly<Record<string, string>>): BuiltCredentials {
  const fields = accountCredentialFields(provider);
  if (!fields) return { ok: false, message: "This provider's credentials cannot be replaced here." };
  const credentials: Record<string, unknown> = {};
  const groups = new Map<string, AccountCredentialField[]>();
  for (const field of fields) {
    if (field.optionalGroup) {
      groups.set(field.optionalGroup, [...(groups.get(field.optionalGroup) ?? []), field]);
      continue;
    }
    const typed = (values[accountFieldId(field)] ?? "").trim();
    if (typed === "") return { ok: false, message: `Enter ${field.label}.` };
    credentials[field.key] = credentialFieldValue(field, values[accountFieldId(field)] ?? "");
  }
  for (const [group, members] of groups) {
    const filled = members.filter((field) => (values[accountFieldId(field)] ?? "").trim() !== "");
    if (filled.length === 0) continue;
    const missing = members.find((field) => !filled.includes(field));
    if (missing) return { ok: false, message: `Finish the ${group === "sipTrunk" ? "SIP trunk" : group} details: enter ${missing.label}, or clear the rest.` };
    credentials[group] = Object.fromEntries(members.map((field) => [field.key, credentialFieldValue(field, values[accountFieldId(field)] ?? "")]));
  }
  return { ok: true, credentials };
}
