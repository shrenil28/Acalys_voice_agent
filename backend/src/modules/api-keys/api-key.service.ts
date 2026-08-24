import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { apiKeys, assistants, auditEvents } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { constantTimeEqual, randomToken, sha256 } from "../../common/security/hashing.js";
import { normalizeAllowedOrigins, normalizeAllowedOrigin } from "./api-key-origin-policy.js";
import { newId } from "../../common/security/ids.js";
import type { z } from "zod";
import type { CreateApiKeySchema, PatchApiKeySchema } from "./api-key.schemas.js";

type CreateInput = z.infer<typeof CreateApiKeySchema>;
type PatchInput = z.infer<typeof PatchApiKeySchema>;

function serialize(row: typeof apiKeys.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes,
    allowedOrigins: row.allowedOrigins,
    allowedAssistants: row.allowedAssistants,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class ApiKeyService {
  constructor(private readonly database: Database) {}

  async list(orgId: string) {
    const rows = await this.database.db.select().from(apiKeys)
      .where(eq(apiKeys.orgId, orgId))
      .orderBy(desc(apiKeys.createdAt));
    return rows.map(serialize);
  }

  async create(orgId: string, userId: string | undefined, input: CreateInput, requestId?: string) {
    if (input.allowedAssistants.length) {
      const rows = await this.database.db.select({ id: assistants.id }).from(assistants)
        .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt)));
      const owned = new Set(rows.map((row) => row.id));
      if (input.allowedAssistants.some((id) => !owned.has(id))) {
        throw Errors.validation({ allowedAssistants: "One or more assistants do not belong to this organization." });
      }
    }

    const id = newId("apiKey");
    // The public prefix is derived from the unique key id instead of a sanitized random token;
    // this avoids rare short/empty prefixes and gives logs a stable non-secret identifier.
    const publicPart = id.slice(-16);
    const secret = randomToken(32);
    const prefix = `ak_live_${publicPart}`;
    const token = `${prefix}_${secret}`;
    const expiresAt = input.expiresAt === null || input.expiresAt === undefined ? null : new Date(input.expiresAt);

    await this.database.db.transaction(async (tx) => {
      if (expiresAt) {
        const authorityNow = await databaseAuthorityNow(tx);
        if (expiresAt <= authorityNow) {
          throw Errors.validation({ expiresAt: "expiresAt must be in the future." });
        }
      }
      await tx.insert(apiKeys).values({
        id,
        orgId,
        createdByUserId: userId ?? null,
        name: input.name,
        prefix,
        secretHash: sha256(secret),
        scopes: [...new Set(input.scopes)],
        allowedOrigins: normalizeAllowedOrigins(input.allowedOrigins),
        allowedAssistants: [...new Set(input.allowedAssistants)],
        expiresAt,
      });
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "api_key.created",
        resourceType: "api_key",
        resourceId: id,
        requestId,
        metadata: { name: input.name, scopes: input.scopes, prefix },
      });
    });

    const [row] = await this.database.db.select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1);
    if (!row) throw new Error("API key insert disappeared");
    return { ...serialize(row), token };
  }

  async patch(orgId: string, id: string, input: PatchInput, userId: string | undefined, requestId?: string) {
    if (input.allowedAssistants?.length) {
      const rows = await this.database.db.select({ id: assistants.id }).from(assistants)
        .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt)));
      const owned = new Set(rows.map((row) => row.id));
      if (input.allowedAssistants.some((assistantId) => !owned.has(assistantId))) {
        throw Errors.validation({ allowedAssistants: "One or more assistants do not belong to this organization." });
      }
    }
    const expiresAt = input.expiresAt === undefined ? undefined : input.expiresAt === null ? null : new Date(input.expiresAt);
    let updated: typeof apiKeys.$inferSelect | undefined;
    await this.database.db.transaction(async (tx) => {
      if (expiresAt) {
        const authorityNow = await databaseAuthorityNow(tx);
        if (expiresAt <= authorityNow) {
          throw Errors.validation({ expiresAt: "expiresAt must be in the future." });
        }
      }
      const [row] = await tx.update(apiKeys).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.scopes !== undefined ? { scopes: [...new Set(input.scopes)] } : {}),
        ...(input.allowedOrigins !== undefined ? { allowedOrigins: normalizeAllowedOrigins(input.allowedOrigins) } : {}),
        ...(input.allowedAssistants !== undefined ? { allowedAssistants: [...new Set(input.allowedAssistants)] } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(apiKeys.id, id), eq(apiKeys.orgId, orgId), isNull(apiKeys.revokedAt))).returning();
      if (!row) throw Errors.notFound("api_key");
      updated = row;
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId,
        action: "api_key.updated", resourceType: "api_key", resourceId: id, requestId,
        metadata: { changedFields: Object.keys(input) },
      });
    });
    if (!updated) throw Errors.notFound("api_key");
    return serialize(updated);
  }

  async revoke(orgId: string, id: string, userId: string | undefined, requestId?: string) {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [row] = await tx.update(apiKeys)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(eq(apiKeys.id, id), eq(apiKeys.orgId, orgId), isNull(apiKeys.revokedAt)))
        .returning({ id: apiKeys.id });
      if (!row) throw Errors.notFound("api_key");
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId,
        action: "api_key.revoked", resourceType: "api_key", resourceId: id, requestId, metadata: {},
      });
    });
  }

  async authenticate(rawAuthorization: string | undefined, origin: string | undefined): Promise<Principal> {
    const match = /^Bearer\s+(ak_live_[A-Za-z0-9]+)_([A-Za-z0-9_-]+)$/i.exec(rawAuthorization ?? "");
    if (!match) throw Errors.unauthorized("A valid Acalys API key is required.");
    const prefix = match[1]!;
    const secret = match[2]!;
    const [row] = await this.database.db.select().from(apiKeys)
      .where(and(
        eq(apiKeys.prefix, prefix),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), sql`${apiKeys.expiresAt} > clock_timestamp()`),
      )).limit(1);
    if (!row || !constantTimeEqual(row.secretHash, sha256(secret))) {
      throw Errors.unauthorized("A valid Acalys API key is required.");
    }

    if (row.allowedOrigins.length > 0 && !row.allowedOrigins.includes("*")) {
      const normalizedOrigin = origin ? normalizeAllowedOrigin(origin) : null;
      if (!normalizedOrigin || !row.allowedOrigins.includes(normalizedOrigin)) {
        throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "This API key cannot be used from this origin.");
      }
    }

    void this.database.client`
      UPDATE api_keys
      SET last_used_at = clock_timestamp(), updated_at = GREATEST(updated_at, clock_timestamp())
      WHERE id = ${row.id}
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > clock_timestamp())
        AND (last_used_at IS NULL OR last_used_at < clock_timestamp() - interval '5 minutes')
    `.catch(() => undefined);

    return {
      authType: "apiKey",
      actorId: row.id,
      apiKeyId: row.id,
      orgId: row.orgId,
      scopes: row.scopes,
      allowedAssistants: row.allowedAssistants,
    };
  }
}
