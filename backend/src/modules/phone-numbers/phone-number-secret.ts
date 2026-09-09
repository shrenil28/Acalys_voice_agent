export function phoneNumberSecretAad(orgId: string, phoneNumberId: string): string {
  return `acalys:phone-number:${orgId}:${phoneNumberId}:provider-secret`;
}

/**
 * Header values are bound to the number they belong to, not to one header row.
 *
 * The row is identified by (phone_number_id, name), and a name is renamed by deleting the
 * row and writing a new one, so binding to the name would make a rename indistinguishable
 * from a replay of a different header's ciphertext. Binding to the number keeps a value from
 * being moved between tenants or between registrations, which is what the AAD is for.
 */
export function phoneNumberServerHeaderAad(orgId: string, phoneNumberId: string): string {
  return `acalys:phone-number:${orgId}:${phoneNumberId}:server-header`;
}
