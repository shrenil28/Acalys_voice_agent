import { z } from "zod";

/**
 * Twilio account credentials, schema version 1.
 *
 * Strict: an unknown field is refused rather than encrypted and ignored. A future shape (for
 * example API key + secret instead of the account auth token) is a new version beside this one,
 * never an edit to it -- stored documents are read with the version they were written under.
 */
export const TwilioCredentialsV1Schema = z.object({
  accountSid: z.string().regex(/^AC[0-9a-fA-F]{32}$/),
  authToken: z.string().min(1).max(4096),
}).strict();

export type TwilioCredentials = z.infer<typeof TwilioCredentialsV1Schema>;

/**
 * The shape phone-number registration used to write into per-number envelopes.
 *
 * Deliberately lenient: the carrier paths have always accepted any non-empty pair, and the
 * migration re-checks a document against the strict schema before adopting it.
 */
export const TwilioLegacyEnvelopeSchema = z.object({
  accountSid: z.string().min(1),
  authToken: z.string().min(1),
}).transform((value): TwilioCredentials => ({ accountSid: value.accountSid, authToken: value.authToken }));
