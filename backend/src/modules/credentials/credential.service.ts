import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, organizationCredentials, outboxEvents, toolDrafts, tools } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import type { CreateCredentialInput } from "./credential.schemas.js";

function normalizeCredentialName(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

function credentialAad(orgId: string, credentialId: string): string {
  return `acalys:credential:${orgId}:${credentialId}:client-secret`;
}

function serialize(row: typeof organizationCredentials.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    tokenUrl: row.tokenUrl,
    clientId: row.clientId,
    scope: row.scope,
    hasClientSecret: true as const,
    secretRotatedAt: row.secretRotatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type ResolvedOAuthCredential = {
  id: string;
  orgId: string;
  name: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

@Injectable()
export class CredentialService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async list(orgId: string) {
    const rows = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .orderBy(desc(organizationCredentials.createdAt), desc(organizationCredentials.id));
    return rows.map(serialize);
  }

  async create(orgId: string, userId: string | undefined, input: CreateCredentialInput, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    const id = newId("credential");
    const encrypted = this.encryption.encrypt(input.clientSecret, credentialAad(orgId, id));

    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(organizationCredentials).values({
          id,
          orgId,
          createdByUserId: userId,
          name: input.name,
          normalizedName: normalizeCredentialName(input.name),
          tokenUrl: input.tokenUrl,
          clientId: input.clientId,
          scope: input.scope,
          clientSecretCiphertext: encrypted.ciphertext,
          clientSecretIv: encrypted.iv,
          clientSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
        });
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId,
          action: "credential.created",
          resourceType: "credential",
          resourceId: id,
          requestId,
          metadata: { name: input.name, tokenOrigin: new URL(input.tokenUrl).origin, hasScope: input.scope.length > 0 },
        });
        await tx.insert(outboxEvents).values({
          id: newId("event"),
          orgId,
          eventType: "credential.created",
          aggregateType: "credential",
          aggregateId: id,
          payload: { id, name: input.name },
        });
      });
    } catch (error: any) {
      if (error?.code === "23505" || error?.cause?.code === "23505" || String(error?.message).includes("23505") || String(error).includes("organization_credentials_org_name_uidx")) {
        throw Errors.conflict("CREDENTIAL_NAME_EXISTS", "An active credential with this name already exists.");
      }
      throw error;
    }

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw new Error("Credential insert disappeared");
    return serialize(row);
  }

  async remove(orgId: string, id: string, userId: string | undefined, requestId?: string): Promise<void> {
    if (!userId) throw Errors.unauthorized();
    const now = new Date();
    await this.database.db.transaction(async (tx) => {
      const [credential] = await tx.select({ id: organizationCredentials.id, name: organizationCredentials.name })
        .from(organizationCredentials)
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          isNull(organizationCredentials.deletedAt),
        ))
        .limit(1)
        .for("update");
      if (!credential) throw Errors.notFound("credential");

      const [inUse] = await tx.select({ id: tools.id }).from(tools)
        .where(and(eq(tools.orgId, orgId), eq(tools.credentialId, id), isNull(tools.deletedAt)))
        .limit(1);
      if (inUse) {
        throw Errors.conflict(
          "CREDENTIAL_IN_USE",
          "This credential is attached to an active published tool. Remove it from the tool before deleting the credential.",
          { toolId: inUse.id, usage: "published_tool" },
        );
      }

      const [draftUse] = await tx.select({ toolId: toolDrafts.toolId, userId: toolDrafts.userId }).from(toolDrafts)
        .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.credentialId, id)))
        .limit(1);
      if (draftUse) {
        throw Errors.conflict(
          "CREDENTIAL_IN_USE",
          "This credential is attached to an active tool draft. Remove it from every draft before deleting the credential.",
          { toolId: draftUse.toolId, usage: "tool_draft" },
        );
      }

      await tx.update(organizationCredentials)
        .set({ deletedAt: now, deletedByUserId: userId, updatedAt: now })
        .where(eq(organizationCredentials.id, id));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.deleted",
        resourceType: "credential",
        resourceId: id,
        requestId,
        metadata: { name: credential.name },
      });
      await tx.insert(outboxEvents).values({
        id: newId("event"),
        orgId,
        eventType: "credential.deleted",
        aggregateType: "credential",
        aggregateId: id,
        payload: { id },
      });
    });
  }

  /**
   * Server-side boundary for future tool/provider runtimes. Never expose this value from a
   * controller, log it, place it on the outbox, or serialize it into an audit event.
   */
  async resolveClientSecret(orgId: string, id: string): Promise<ResolvedOAuthCredential> {
    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    if (row.keyVersion !== 1) {
      throw new ApiError(500, "CREDENTIAL_KEY_VERSION_UNSUPPORTED", "Credential encryption key version is not supported.");
    }

    try {
      const clientSecret = this.encryption.decrypt({
        ciphertext: row.clientSecretCiphertext,
        iv: row.clientSecretIv,
        tag: row.clientSecretTag,
        keyVersion: row.keyVersion,
      }, credentialAad(orgId, id));
      return {
        id: row.id,
        orgId: row.orgId,
        name: row.name,
        tokenUrl: row.tokenUrl,
        clientId: row.clientId,
        clientSecret,
        scope: row.scope,
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, "CREDENTIAL_DECRYPTION_FAILED", "Credential could not be decrypted.");
    }
  }
}
