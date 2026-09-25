import { z } from "zod";

export function normalizeTelephonyProviderAccountName(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

// NFKC can expand a short name (U+FDFA becomes 18 characters), so the stored uniqueness key is
// bounded here too; otherwise the database length check would surface as an internal error.
const AccountNameSchema = z.string().trim().min(1).max(120).refine(
  (value) => [...normalizeTelephonyProviderAccountName(value)].length <= 120,
  { message: "Name is too long after normalization." },
);
const SecretSchema = z.string().min(1).max(4096);

/**
 * Provider-specific credentials are a closed union rather than an open JSON object. Adding a
 * carrier requires an explicit schema and adapter decision; unknown fields are never encrypted
 * and silently ignored.
 */
export const TwilioTelephonyCredentialsSchema = z.object({
  accountSid: z.string().regex(/^AC[0-9a-fA-F]{32}$/),
  authToken: SecretSchema,
}).strict();

export const CreateTelephonyProviderAccountSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("twilio"),
    name: AccountNameSchema,
    credentials: TwilioTelephonyCredentialsSchema,
  }).strict(),
]);

/** A rotation supplies a complete replacement set; no old secret field is silently retained. */
export const RotateTelephonyProviderAccountSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("twilio"),
    credentials: TwilioTelephonyCredentialsSchema,
  }).strict(),
]);

export type CreateTelephonyProviderAccount = z.infer<typeof CreateTelephonyProviderAccountSchema>;
export type RotateTelephonyProviderAccount = z.infer<typeof RotateTelephonyProviderAccountSchema>;
export type TelephonyProviderCredentials = z.infer<typeof TwilioTelephonyCredentialsSchema>;

export function serializeTelephonyProviderCredentials(
  input: CreateTelephonyProviderAccount | RotateTelephonyProviderAccount,
): string {
  return JSON.stringify(input.credentials);
}

export function parseTelephonyProviderCredentials(
  provider: string,
  plaintext: string,
): TelephonyProviderCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new Error("Stored telephony provider credentials are not valid JSON.");
  }
  if (provider === "twilio") return TwilioTelephonyCredentialsSchema.parse(parsed);
  throw new Error(`No telephony credential schema is registered for provider ${provider}.`);
}
