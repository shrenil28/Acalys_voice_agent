/**
 * The AAD a toll-free verification's sensitive fields (business registration number, notification
 * e-mail) are encrypted under: bound to the organization and the row, so a ciphertext can never be
 * replayed into another organization's verification. Shared by writes, reads and key rotation.
 */
export function usTollFreeSensitiveAad(orgId: string, verificationId: string): string {
  return `acalys:us-toll-free-verification:${orgId}:${verificationId}:sensitive`;
}
