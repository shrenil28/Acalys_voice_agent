import { z } from "zod";

/**
 * Vonage account credentials, schema version 1.
 *
 * - `apiKey` and `apiSecret` are the pair from the Vonage API dashboard, sent as HTTP basic auth
 *   to the Applications and Numbers APIs. The key is the basic-auth username, so it can never
 *   contain a colon.
 * - `signatureSecret` is the account's signature secret, which keys the HS256 JWT Vonage puts in
 *   the `Authorization` header of every signed Voice callback. Vonage has no endpoint that reads
 *   it back, so it cannot be probed: the first signed callback is its only proof.
 * - `sipTrunk` is the customer's own Vonage SIP trunk, present when the organization places
 *   outbound calls. Vonage creates trunks only in its dashboard, so the customer makes it and
 *   Acalys holds what LiveKit needs to dial it: `<domain>.sip-<region>.vonage.com` with the
 *   trunk's digest credential. The host is built from these parts and a fixed suffix, so a
 *   credential can never point LiveKit at an arbitrary host.
 *
 * Strict: an unknown field is refused.
 */
export const VONAGE_SIP_REGIONS = ["us", "eu", "ap"] as const;
export type VonageSipRegion = (typeof VONAGE_SIP_REGIONS)[number];

/** A Vonage SIP domain: 5-32 letters, digits and dashes (Vonage's own rule), kept lower case. */
export const VONAGE_SIP_DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]{3,30})[a-z0-9]$/;

/** Vonage's own digest-password rule: 12-64 characters with a digit, a lower- and an upper-case letter. */
const SipPassword = z.string().min(12).max(64)
  .regex(/^[\x21-\x7e]+$/, "Use printable characters without spaces.")
  .regex(/[a-z]/, "Include a lower-case letter.")
  .regex(/[A-Z]/, "Include an upper-case letter.")
  .regex(/[0-9]/, "Include a digit.");

export const VonageSipTrunkSchema = z.object({
  domain: z.string().regex(VONAGE_SIP_DOMAIN_PATTERN, "Use the trunk's Vonage domain name, 5-32 lower-case letters, digits or dashes."),
  region: z.enum(VONAGE_SIP_REGIONS),
  username: z.string().regex(/^[A-Za-z0-9_.-]{4,64}$/, "Use 4-64 letters, digits, dots, dashes or underscores."),
  password: SipPassword,
}).strict();

export const VonageCredentialsV1Schema = z.object({
  apiKey: z.string().regex(/^[A-Za-z0-9]{6,32}$/, "Use the Vonage API key."),
  apiSecret: z.string().regex(/^[\x21-\x7e]{8,128}$/, "Use the Vonage API secret."),
  signatureSecret: z.string().regex(/^[\x21-\x7e]{16,128}$/, "Use the Vonage signature secret (16 or more characters)."),
  sipTrunk: VonageSipTrunkSchema.optional(),
}).strict();

export type VonageCredentials = z.infer<typeof VonageCredentialsV1Schema>;
export type VonageSipTrunk = z.infer<typeof VonageSipTrunkSchema>;

/**
 * Where LiveKit dials a Vonage SIP trunk: its regional endpoint over TCP (Vonage serves UDP and
 * TCP on 5060 and TLS 1.2 on 5061; TCP is what every other integration of it uses, and TLS is a
 * certification question). A pure function of validated fields, so the host is always
 * `<domain>.sip-<region>.vonage.com`.
 */
export function vonageTrunkTarget(trunk: VonageSipTrunk): { address: string; transport: "tcp" } {
  return { address: `${trunk.domain}.sip-${trunk.region}.vonage.com:5060`, transport: "tcp" };
}
