/**
 * The AAD a toll-free verification's sensitive fields (business registration number, notification
 * e-mail) are encrypted under: bound to the organization and the row, so a ciphertext can never be
 * replayed into another organization's verification. Shared by writes, reads and key rotation.
 */
export function usTollFreeSensitiveAad(orgId: string, verificationId: string): string {
  return `acalys:us-toll-free-verification:${orgId}:${verificationId}:sensitive`;
}

/**
 * The AAD a drafted brand's sensitive fields (tax id, contact names, e-mail, phones, address) are
 * encrypted under: bound to the organization and the row, like a toll-free verification's.
 */
export function usBrandSensitiveAad(orgId: string, brandId: string): string {
  return `acalys:us-a2p-brand:${orgId}:${brandId}:sensitive`;
}
