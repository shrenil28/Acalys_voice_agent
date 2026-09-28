import { z } from "zod";

/**
 * Vobiz account credentials, schema version 1: the Auth ID (`MA_…` for a main account, `SA_…`
 * for a subaccount) and its Auth Token. The token authenticates every API request (as the
 * `X-Auth-Token` header) and keys the HMAC on every callback Vobiz signs for this account.
 *
 * Vobiz's identifiers carry an underscore where Plivo's do not, which is what keeps the two
 * otherwise identically-named credential documents apart. Strict: an unknown field is refused.
 */
export const VOBIZ_AUTH_ID_PATTERN = /^(MA|SA)_[A-Z0-9]{4,32}$/;

export const VobizCredentialsV1Schema = z.object({
  authId: z.string().regex(VOBIZ_AUTH_ID_PATTERN, "Use the Vobiz Auth ID (MA_… or SA_…)."),
  authToken: z.string().regex(/^[\x21-\x7e]{16,4096}$/, "Use the Vobiz Auth Token."),
}).strict();

export type VobizCredentials = z.infer<typeof VobizCredentialsV1Schema>;
