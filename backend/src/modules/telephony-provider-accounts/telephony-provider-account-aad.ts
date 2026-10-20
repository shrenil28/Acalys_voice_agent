/** Shared by account writes, adapter reads, and encryption-key rotation. */
export function telephonyProviderAccountSecretAad(orgId: string, accountId: string): string {
  return `acalys:telephony-provider-account:${orgId}:${accountId}:credentials`;
}
