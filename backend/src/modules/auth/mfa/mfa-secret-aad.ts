/**
 * The additional authenticated data a TOTP secret is bound to.
 *
 * Its own file so the encrypted-domain registry can import it without reaching into the MFA service, and so
 * re-encryption during key rotation reproduces exactly the string enrolment used. A secret that decrypts
 * only as the user it was stored for cannot be replayed into someone else's row.
 */
export function mfaSecretAad(userId: string): string {
  return `mfa:totp:${userId}`;
}
