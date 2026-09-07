export function phoneNumberSecretAad(orgId: string, phoneNumberId: string): string {
  return `acalys:phone-number:${orgId}:${phoneNumberId}:provider-secret`;
}
