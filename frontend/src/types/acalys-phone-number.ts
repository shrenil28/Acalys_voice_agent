/**
 * Phone numbers — the endpoints assistants answer on.
 *
 * `PhoneNumberDraft` is exactly what the import dialog produces, so the dialog
 * can hand its result straight to the store without a mapping layer. Provider
 * credentials (auth tokens, API secrets) are deliberately absent: they belong
 * to the import request, not to the record the dashboard keeps around.
 */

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
};
