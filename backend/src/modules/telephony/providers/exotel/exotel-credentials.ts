import { z } from "zod";

/**
 * Exotel account credentials, schema version 1.
 *
 * - `accountSid` names the account in every API path (`/v1/Accounts/{sid}/…`,
 *   `/v2/accounts/{sid}/…`) and in its SIP domain (`{sid}.pstn.exotel.com`), so it is held to
 *   what can sit safely in both: letters, digits and dashes.
 * - `apiKey` and `apiToken` are the pair from API Settings, sent as HTTP basic auth. The key is
 *   the basic-auth username, so it can never contain a colon.
 * - `region` is the Exotel cluster the account lives in. Each cluster has its own API host and
 *   an account exists in exactly one, so it is asked for rather than guessed: probing the wrong
 *   cluster would read as bad credentials.
 *
 * Strict: an unknown field is refused.
 */
export const EXOTEL_ACCOUNT_SID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{1,63}$/;

export const EXOTEL_REGIONS = ["mumbai", "singapore"] as const;
export type ExotelRegion = (typeof EXOTEL_REGIONS)[number];

export const ExotelCredentialsV1Schema = z.object({
  accountSid: z.string().regex(EXOTEL_ACCOUNT_SID_PATTERN, "Use the Exotel Account SID from API Settings."),
  apiKey: z.string().regex(/^[\x21-\x39\x3b-\x7e]{8,256}$/, "Use the Exotel API Key."),
  apiToken: z.string().regex(/^[\x21-\x7e]{8,512}$/, "Use the Exotel API Token."),
  region: z.enum(EXOTEL_REGIONS),
}).strict();

export type ExotelCredentials = z.infer<typeof ExotelCredentialsV1Schema>;
