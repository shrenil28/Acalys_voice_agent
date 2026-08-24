// Shared between OutboxPublisherService (lazy-generates + reads) and WebhookSettingsService
// (rotates) so both ever derive the same AAD for the same organization's signing secret.
export function organizationSigningSecretAad(orgId: string): string {
  return `organization_webhook_signing_secret:${orgId}`;
}
