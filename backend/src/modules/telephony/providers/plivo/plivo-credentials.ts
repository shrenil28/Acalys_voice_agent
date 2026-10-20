import { z } from "zod";

/**
 * Plivo account credentials, schema version 1: the Auth ID (`MA…` for a main account, `SA…` for
 * a subaccount) and its Auth Token. The token signs every webhook Plivo sends for this account
 * (the V3 signature), so the same pair both configures the account and proves its callbacks.
 *
 * Strict: an unknown field is refused rather than encrypted and ignored.
 */
export const PlivoCredentialsV1Schema = z.object({
  authId: z.string().regex(/^(MA|SA)[A-Z0-9]{18}$/, "Use the Plivo Auth ID (MA… or SA…, 20 characters)."),
  authToken: z.string().regex(/^[\x21-\x7e]{16,4096}$/, "Use the Plivo Auth Token."),
}).strict();

export type PlivoCredentials = z.infer<typeof PlivoCredentialsV1Schema>;
