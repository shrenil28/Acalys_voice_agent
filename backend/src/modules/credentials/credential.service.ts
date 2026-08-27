import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { auditEvents, organizationCredentials, toolDrafts, tools } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import type { CreateCredentialInput, RotateCredentialInput } from "./credential.schemas.js";
import {
  CUSTOM_HTTP_PROVIDER,
  capabilitiesFor,
  familiesWithCapability,
  type CredentialCapability,
  type CredentialFamily,
  type CredentialKind,
} from "./credential-policy.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";

function normalizeCredentialName(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

/**
 * Shared so the runtime decrypts with exactly the same binding. A second definition that
 * drifted would either fail to decrypt or, worse, decrypt something it should not.
 */
export function credentialAad(orgId: string, credentialId: string): string {
  return `acalys:credential:${orgId}:${credentialId}:client-secret`;
}

/**
 * The safe projection of a credential.
 *
 * No ciphertext, IV, tag or key version: those are storage details of a secret, and a reader
 * that never needs them cannot leak them. `hasClientSecret` reports presence only, which is
 * all a client can act on.
 *
 * Capabilities are derived here rather than read from a column, so what the API reports and
 * what the service enforces come from the same policy and cannot drift.
 */
function serialize(row: typeof organizationCredentials.$inferSelect) {
  const family = row.family as CredentialFamily;
  const kind = row.kind as CredentialKind;
  return {
    id: row.id,
    name: row.name,
    family,
    providerKey: row.providerKey,
    kind,
    capabilities: capabilitiesFor({ family, providerKey: row.providerKey, kind }),
    encryptionEnabled: row.encryptionEnabled,
    // OAuth2-only configuration. Null for the other kinds rather than an empty string, which
    // would read as "configured with nothing".
    tokenUrl: row.tokenUrl,
    clientId: row.clientId,
    scope: row.scope,
    hasClientSecret: true as const,
    secretRotatedAt: row.secretRotatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The single plaintext secret a credential carries, whatever the dialog calls it.
 *
 * All three kinds store exactly one secret; only its label differs (Client Secret, Signing
 * Secret, Token). Collapsing them here keeps one encrypted slot rather than three columns
 * where two are always null.
 */
function secretOf(input: CreateCredentialInput): string {
  switch (input.kind) {
    case "oauth2": return input.clientSecret;
    case "hmac": return input.signingSecret;
    case "bearer": return input.token;
  }
}

/** The non-secret columns, which exist only for OAuth2. */
function oauthColumnsOf(input: CreateCredentialInput) {
  return input.kind === "oauth2"
    ? { tokenUrl: input.tokenUrl, clientId: input.clientId, scope: input.scope }
    : { tokenUrl: null, clientId: null, scope: null };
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
    const encrypted = this.encryption.encrypt(secretOf(input), credentialAad(orgId, id));
    const oauthColumns = oauthColumnsOf(input);

    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(organizationCredentials).values({
          id,
          orgId,
          createdByUserId: userId,
          name: input.name,
          normalizedName: normalizeCredentialName(input.name),
          // Every credential this API creates authenticates Acalys to the CUSTOMER's server,
          // so it is server_auth for the reserved custom-http provider. The provider family
          // has no create path because its dialog has not been specified.
          family: "server_auth",
          providerKey: CUSTOM_HTTP_PROVIDER,
          kind: input.kind,
          encryptionEnabled: input.encryptionEnabled,
          ...oauthColumns,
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
          // Never the secret, and never a full URL: only the origin, which identifies the
          // endpoint without carrying anything a path or query might hide.
          metadata: {
            name: input.name,
            kind: input.kind,
            ...(input.kind === "oauth2"
              ? { tokenOrigin: new URL(input.tokenUrl).origin, hasScope: input.scope.length > 0 }
              : {}),
          },
        });
        await emitPlatformEvent(tx, {
          orgId,
          type: "credential.created",
          aggregateId: id,
          payload: { id, name: input.name },
        });
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "organization_credentials_org_name_uidx")) {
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

  /**
   * List credentials that can satisfy a capability.
   *
   * Filters on `family`, which is an indexed plain column, so eligibility is answered in SQL
   * without decrypting anything. The families are derived from the same policy the service
   * enforces on write, so a credential can never be offered here and then rejected on save.
   */
  async listWithCapability(orgId: string, capability: CredentialCapability) {
    const families = familiesWithCapability(capability);
    if (families.length === 0) return [];
    const rows = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
        inArray(organizationCredentials.family, [...families]),
      ))
      .orderBy(desc(organizationCredentials.createdAt), desc(organizationCredentials.id));
    return rows.map(serialize);
  }

  /**
   * Replace a credential's secret material.
   *
   * Rotation replaces ONLY the secret. Name, kind and OAuth2 endpoint configuration are
   * metadata changes; folding them in would make "rotate" ambiguous about what it replaced.
   *
   * The row is locked FOR UPDATE so two concurrent rotations serialize rather than
   * interleaving into a state where the stored ciphertext, IV and tag come from different
   * encryptions -- which would be undecryptable rather than merely stale. The same lock makes
   * rotate-versus-delete deterministic: whichever commits first wins, and the loser observes
   * the committed outcome instead of writing over it.
   */
  async rotate(orgId: string, id: string, input: RotateCredentialInput, userId: string | undefined, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(organizationCredentials)
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          isNull(organizationCredentials.deletedAt),
        ))
        .limit(1).for("update");
      // Not-found rather than forbidden for another organization's id, so the response
      // cannot be used to probe which credential ids exist elsewhere.
      if (!existing) throw Errors.notFound("credential");

      const encrypted = this.encryption.encrypt(input.secret, credentialAad(orgId, id));
      await tx.update(organizationCredentials).set({
        clientSecretCiphertext: encrypted.ciphertext,
        clientSecretIv: encrypted.iv,
        clientSecretTag: encrypted.tag,
        keyVersion: encrypted.keyVersion,
        // The database clock, not the API process's. `secret_rotated_at` is written by a
        // column DEFAULT of now() at creation, so a rotation stamped from a second clock
        // could land BEFORE the creation it follows whenever the two disagree -- and the
        // column would then misreport the order of its own history.
        secretRotatedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
      ));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.rotated",
        resourceType: "credential",
        resourceId: id,
        requestId,
        // Neither the new secret nor the old one. That a rotation happened, and to what kind
        // of credential, is the auditable fact.
        metadata: { name: existing.name, kind: existing.kind },
      });
    });

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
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
      await emitPlatformEvent(tx, {
        orgId,
        type: "credential.deleted",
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
    // OAuth2-shaped resolution for an HMAC or Bearer credential would have to invent a token
    // endpoint and client id. Failing closed keeps the execution boundary honest: a caller
    // asking for the wrong shape gets an error, not a half-populated credential.
    if (row.kind !== "oauth2" || row.tokenUrl === null || row.clientId === null) {
      throw new ApiError(500, "CREDENTIAL_KIND_MISMATCH", "Credential is not an OAuth2 client-credentials credential.");
    }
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
        scope: row.scope ?? "",
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, "CREDENTIAL_DECRYPTION_FAILED", "Credential could not be decrypted.");
    }
  }
}
