import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Telnyx account credentials, schema version 1.
 *
 * Two parts, because Telnyx splits what Twilio's auth token does alone:
 *
 * - `apiKey` authenticates Acalys to Telnyx (a v2 API key, `Authorization: Bearer`).
 * - `publicKey` authenticates Telnyx to Acalys. Telnyx signs every Call Control event with the
 *   ACCOUNT's Ed25519 private key, and no API returns the public half -- the customer copies it
 *   from the portal (Keys & Credentials, Public Key). It is not a secret, but it is stored with
 *   the credential because it is what proves a webhook came from this account and no other.
 *
 * Strict, like every credential schema: an unknown field is refused rather than encrypted and
 * ignored, and a future shape is a new version beside this one.
 */
export const TelnyxCredentialsV1Schema = z.object({
  apiKey: z.string().regex(/^KEY[\x21-\x7e]{16,508}$/, "Use a Telnyx API v2 key; it starts with KEY."),
  publicKey: z.string().trim().refine(isEd25519PublicKey, "Use the account's Ed25519 public key, as shown in the Telnyx portal."),
}).strict();

export type TelnyxCredentials = z.infer<typeof TelnyxCredentialsV1Schema>;

/** A base64 Ed25519 public key: exactly 32 bytes once decoded, and canonical base64. */
export function isEd25519PublicKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value;
}

/**
 * The account identity Acalys compares against a verified webhook.
 *
 * Telnyx events carry no account id. What proves the account is that the signature verifies
 * under this account's public key, so the identity IS that key -- fingerprinted, so the value
 * that reaches the event ledger is not the key itself.
 */
export function telnyxAccountIdentifier(credentials: Pick<TelnyxCredentials, "publicKey">): string {
  return `telnyx-pk:${createHash("sha256").update(Buffer.from(credentials.publicKey, "base64")).digest("hex").slice(0, 32)}`;
}
