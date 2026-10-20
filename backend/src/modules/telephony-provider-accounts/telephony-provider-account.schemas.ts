import { z } from "zod";
import {
  parseTelephonyCredentials,
  type TelephonyProviderCredentials,
} from "../telephony/providers/telephony-provider-specs.js";
import { TwilioCredentialsV1Schema } from "../telephony/providers/twilio/twilio-credentials.js";
import { TelnyxCredentialsV1Schema } from "../telephony/providers/telnyx/telnyx-credentials.js";
import { PlivoCredentialsV1Schema } from "../telephony/providers/plivo/plivo-credentials.js";
import { VobizCredentialsV1Schema } from "../telephony/providers/vobiz/vobiz-credentials.js";
import { ExotelCredentialsV1Schema } from "../telephony/providers/exotel/exotel-credentials.js";
import { CloudonixCredentialsV1Schema } from "../telephony/providers/cloudonix/cloudonix-credentials.js";
import { VonageCredentialsV1Schema } from "../telephony/providers/vonage/vonage-credentials.js";
import { AsteriskCredentialsV1Schema } from "../telephony/providers/asterisk/asterisk-credentials.js";

export function normalizeTelephonyProviderAccountName(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

// NFKC can expand a short name (U+FDFA becomes 18 characters), so the stored uniqueness key is
// bounded here too; otherwise the database length check would surface as an internal error.
const AccountNameSchema = z.string().trim().min(1).max(120).refine(
  (value) => [...normalizeTelephonyProviderAccountName(value)].length <= 120,
  { message: "Name is too long after normalization." },
);

/**
 * Provider-specific credentials are a closed union rather than an open JSON object, and each
 * arm is the provider's CURRENT credential schema from the typed telephony registry. A test holds
 * the arms equal to the providers whose `carrierAccount` capability is available.
 */
export const TwilioTelephonyCredentialsSchema = TwilioCredentialsV1Schema;
export const TelnyxTelephonyCredentialsSchema = TelnyxCredentialsV1Schema;

export const CreateTelephonyProviderAccountSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("twilio"),
    name: AccountNameSchema,
    credentials: TwilioTelephonyCredentialsSchema,
  }).strict(),
  z.object({
    provider: z.literal("telnyx"),
    name: AccountNameSchema,
    credentials: TelnyxTelephonyCredentialsSchema,
  }).strict(),
  z.object({
    provider: z.literal("plivo"),
    name: AccountNameSchema,
    credentials: PlivoCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("vobiz"),
    name: AccountNameSchema,
    credentials: VobizCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("exotel"),
    name: AccountNameSchema,
    credentials: ExotelCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("cloudonix"),
    name: AccountNameSchema,
    credentials: CloudonixCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("vonage"),
    name: AccountNameSchema,
    credentials: VonageCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("asterisk"),
    name: AccountNameSchema,
    credentials: AsteriskCredentialsV1Schema,
  }).strict(),
]);

/** A rotation supplies a complete replacement set; no old secret field is silently retained. */
export const RotateTelephonyProviderAccountSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("twilio"),
    credentials: TwilioTelephonyCredentialsSchema,
  }).strict(),
  z.object({
    provider: z.literal("telnyx"),
    credentials: TelnyxTelephonyCredentialsSchema,
  }).strict(),
  z.object({
    provider: z.literal("plivo"),
    credentials: PlivoCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("vobiz"),
    credentials: VobizCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("exotel"),
    credentials: ExotelCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("cloudonix"),
    credentials: CloudonixCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("vonage"),
    credentials: VonageCredentialsV1Schema,
  }).strict(),
  z.object({
    provider: z.literal("asterisk"),
    credentials: AsteriskCredentialsV1Schema,
  }).strict(),
]);

export type CreateTelephonyProviderAccount = z.infer<typeof CreateTelephonyProviderAccountSchema>;
export type RotateTelephonyProviderAccount = z.infer<typeof RotateTelephonyProviderAccountSchema>;
export type { TelephonyProviderCredentials };

export function serializeTelephonyProviderCredentials(
  input: CreateTelephonyProviderAccount | RotateTelephonyProviderAccount,
): string {
  return JSON.stringify(input.credentials);
}

/** Read a stored document with the reader for the schema version it was written under. */
export function parseTelephonyProviderCredentials(
  provider: string,
  schemaVersion: number,
  plaintext: string,
): TelephonyProviderCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new Error("Stored telephony provider credentials are not valid JSON.");
  }
  return parseTelephonyCredentials(provider, schemaVersion, parsed);
}
