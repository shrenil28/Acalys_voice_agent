// Shared between OutboxPublisherService (lazy-generates + reads) and WebhookSettingsService
// (rotates) so both ever derive the same AAD for the same organization's signing secret.
export function organizationSigningSecretAad(orgId: string): string {
  return `organization_webhook_signing_secret:${orgId}`;
}

import { randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { organizations } from "../../common/db/schema.js";
import type { EncryptionService } from "../../common/crypto/encryption.service.js";
import type { Database } from "../../common/db/database.js";

/**
 * The organization's outbound signing secret, generated on first use.
 *
 * Shared rather than copied: both the platform webhook publisher and the campaign server-message
 * publisher sign with the SAME organization secret, so a customer verifies every request Acalys
 * makes to them the same way and needs one secret to do it. Two generators would eventually
 * produce two secrets for one organization, and the second one would look like an attacker.
 *
 * The insert is conditional on the ciphertext still being absent, so two callers racing on first
 * use converge on whichever secret committed rather than one silently overwriting the other's.
 */
export async function organizationSigningSecret(
  database: Database,
  encryption: EncryptionService,
  orgId: string,
): Promise<string> {
  return database.db.transaction(async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).limit(1).for("update");
    if (!org) throw new Error("organization not found");
    if (org.webhookSigningSecretCiphertext && org.webhookSigningSecretIv && org.webhookSigningSecretTag && org.webhookSigningSecretKeyVersion) {
      return encryption.decrypt({
        ciphertext: org.webhookSigningSecretCiphertext,
        iv: org.webhookSigningSecretIv,
        tag: org.webhookSigningSecretTag,
        keyVersion: org.webhookSigningSecretKeyVersion,
      }, organizationSigningSecretAad(orgId));
    }

    const plaintext = randomBytes(32).toString("base64url");
    const encrypted = encryption.encrypt(plaintext, organizationSigningSecretAad(orgId));
    await tx.update(organizations).set({
      webhookSigningSecretCiphertext: encrypted.ciphertext,
      webhookSigningSecretIv: encrypted.iv,
      webhookSigningSecretTag: encrypted.tag,
      webhookSigningSecretKeyVersion: encrypted.keyVersion,
    }).where(and(eq(organizations.id, orgId), isNull(organizations.webhookSigningSecretCiphertext)));
    return plaintext;
  });
}
