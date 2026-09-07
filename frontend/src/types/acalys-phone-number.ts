/** Phone endpoint metadata returned by the dashboard API. Provider secrets are request-only. */

export type PhoneNumberProvider =
  | "acalys"
  | "acalys-sip"
  | "twilio"
  | "vonage"
  | "telnyx"
  | "byo-sip";

export type PhoneNumberDraft = {
  provider: PhoneNumberProvider;
  /** E.164 number, or the SIP URI for the two SIP-backed providers. */
  number: string;
  label: string;
  /** Only Twilio imports can carry SMS; everything else is voice-only. */
  smsEnabled: boolean;
};

export type AcalysPhoneNumber = PhoneNumberDraft & {
  id: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  status: "legacy" | "requires_setup";
  hasProviderCredentials: boolean;
};

/** Request-only secrets. Never place these fields in browser storage. */
export type PhoneNumberImport =
  | { provider: "twilio"; number: string; label: string; smsEnabled: boolean; accountSid: string; authToken: string }
  | { provider: "vonage"; number: string; label: string; apiKey: string; apiSecret: string }
  | { provider: "telnyx"; number: string; label: string; apiKey: string };
