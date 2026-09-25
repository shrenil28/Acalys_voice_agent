import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  auditEvents,
  providerCatalogEntries,
  telephonyProviderAccounts,
} from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { providerSupportsPhoneNumberRegistration } from "../provider-catalog/provider-registry.js";
import { telephonyProviderAccountSecretAad } from "./telephony-provider-account-aad.js";
import {
  normalizeTelephonyProviderAccountName,
  parseTelephonyProviderCredentials,
  serializeTelephonyProviderCredentials,
  type CreateTelephonyProviderAccount,
  type RotateTelephonyProviderAccount,
  type TelephonyProviderCredentials,
} from "./telephony-provider-account.schemas.js";

function accountNotFound(): ApiError {
  return new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "Telephony provider account not found.");
}

function present(row: typeof telephonyProviderAccounts.$inferSelect) {
  return {
    id: row.id,
    provider: row.providerKey,
    name: row.name,
    secretVersion: row.secretVersion,
    hasCredentials: true as const,
    secretRotatedAt: row.secretRotatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type ResolvedTelephonyProviderAccount = {
  id: string;
  orgId: string;
  provider: "twilio";
  secretVersion: number;
  credentials: TelephonyProviderCredentials;
};

@Injectable()
export class TelephonyProviderAccountService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async list(orgId: string) {
    const rows = await this.database.db.select().from(telephonyProviderAccounts)
      .where(and(
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      ))
      .orderBy(desc(telephonyProviderAccounts.createdAt), desc(telephonyProviderAccounts.id));
    return rows.map(present);
  }

  async get(orgId: string, id: string) {
    const [row] = await this.database.db.select().from(telephonyProviderAccounts)
      .where(and(
        eq(telephonyProviderAccounts.id, id),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1);
    if (!row) throw accountNotFound();
    return present(row);
  }

  async create(
    orgId: string,
    input: CreateTelephonyProviderAccount,
    userId: string | undefined,
    requestId?: string,
  ) {
    if (!userId) throw Errors.unauthorized();
    const id = newId("telephonyProviderAccount");
    const encrypted = this.encryption.encrypt(
      serializeTelephonyProviderCredentials(input),
      telephonyProviderAccountSecretAad(orgId, id),
    );

    try {
      await this.database.db.transaction(async (tx) => {
        const [catalogue] = await tx.select({ enabled: providerCatalogEntries.enabled })
          .from(providerCatalogEntries)
          .where(and(
            eq(providerCatalogEntries.kind, "phone"),
            eq(providerCatalogEntries.providerKey, input.provider),
          )).limit(1);
        if (!providerSupportsPhoneNumberRegistration(input.provider) || catalogue?.enabled !== true) {
          throw Errors.conflict(
            "TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE",
            "This deployment has not certified account operations for that telephony provider.",
          );
        }

        await tx.insert(telephonyProviderAccounts).values({
          id,
          orgId,
          createdByUserId: userId,
          providerKey: input.provider,
          name: input.name,
          normalizedName: normalizeTelephonyProviderAccountName(input.name),
          secretCiphertext: encrypted.ciphertext,
          secretIv: encrypted.iv,
          secretTag: encrypted.tag,
          encryptionKeyVersion: encrypted.keyVersion,
        });
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId,
          action: "telephony_provider_account.created",
          resourceType: "telephony_provider_account",
          resourceId: id,
          requestId,
          metadata: { provider: input.provider, name: input.name, secretVersion: 1 },
        });
        await emitPlatformEvent(tx, {
          orgId,
          type: "telephony_provider_account.created",
          aggregateId: id,
          payload: { id, provider: input.provider, name: input.name, secretVersion: 1 },
        });
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "telephony_provider_accounts_org_provider_name_uidx")) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_NAME_EXISTS",
          "An active account with this name already exists for that provider.",
        );
      }
      throw error;
    }

    return this.get(orgId, id);
  }

  async rotate(
    orgId: string,
    id: string,
    input: RotateTelephonyProviderAccount,
    userId: string | undefined,
    requestId?: string,
  ) {
    if (!userId) throw Errors.unauthorized();
    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(telephonyProviderAccounts)
        .where(and(
          eq(telephonyProviderAccounts.id, id),
          eq(telephonyProviderAccounts.orgId, orgId),
          isNull(telephonyProviderAccounts.deletedAt),
        )).limit(1).for("update");
      if (!existing) throw accountNotFound();
      if (input.provider !== existing.providerKey) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_PROVIDER_MISMATCH",
          "A telephony provider account cannot change provider during credential rotation.",
        );
      }

      const encrypted = this.encryption.encrypt(
        serializeTelephonyProviderCredentials(input),
        telephonyProviderAccountSecretAad(orgId, id),
      );
      const nextVersion = existing.secretVersion + 1;
      // Strictly later even on a database clock whose visible precision would otherwise make
      // two very fast rotations share a timestamp and violate the version/timestamp invariant.
      const rotatedAt = sql`GREATEST(
        clock_timestamp(),
        secret_rotated_at + interval '1 microsecond'
      )`;
      await tx.update(telephonyProviderAccounts).set({
        secretCiphertext: encrypted.ciphertext,
        secretIv: encrypted.iv,
        secretTag: encrypted.tag,
        encryptionKeyVersion: encrypted.keyVersion,
        secretVersion: nextVersion,
        secretRotatedAt: rotatedAt,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyProviderAccounts.id, id));
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "telephony_provider_account.rotated",
        resourceType: "telephony_provider_account",
        resourceId: id,
        requestId,
        metadata: { provider: existing.providerKey, secretVersion: nextVersion },
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "telephony_provider_account.rotated",
        aggregateId: id,
        payload: { id, provider: existing.providerKey, secretVersion: nextVersion },
      });
    });
    return this.get(orgId, id);
  }

  async remove(orgId: string, id: string, userId: string | undefined, requestId?: string): Promise<void> {
    if (!userId) throw Errors.unauthorized();
    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(telephonyProviderAccounts)
        .where(and(
          eq(telephonyProviderAccounts.id, id),
          eq(telephonyProviderAccounts.orgId, orgId),
          isNull(telephonyProviderAccounts.deletedAt),
        )).limit(1).for("update");
      if (!existing) throw accountNotFound();

      await tx.update(telephonyProviderAccounts).set({
        deletedAt: sql`clock_timestamp()`,
        deletedByUserId: userId,
        secretCiphertext: null,
        secretIv: null,
        secretTag: null,
        encryptionKeyVersion: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyProviderAccounts.id, id));
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "telephony_provider_account.deleted",
        resourceType: "telephony_provider_account",
        resourceId: id,
        requestId,
        metadata: { provider: existing.providerKey, name: existing.name, secretVersion: existing.secretVersion },
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "telephony_provider_account.deleted",
        aggregateId: id,
        payload: { id, provider: existing.providerKey, secretVersion: existing.secretVersion },
      });
    });
  }

  /** Adapter-only secret boundary. Never return this value from a controller or log it. */
  async resolve(
    orgId: string,
    id: string,
    expectedProvider?: string,
    expectedSecretVersion?: number,
  ): Promise<ResolvedTelephonyProviderAccount> {
    const [row] = await this.database.db.select().from(telephonyProviderAccounts)
      .where(and(
        eq(telephonyProviderAccounts.id, id),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1);
    if (!row || !row.secretCiphertext || !row.secretIv || !row.secretTag || row.encryptionKeyVersion === null) {
      throw accountNotFound();
    }
    if (expectedProvider !== undefined && row.providerKey !== expectedProvider) {
      throw Errors.conflict("TELEPHONY_PROVIDER_ACCOUNT_PROVIDER_MISMATCH", "The account belongs to a different provider.");
    }
    if (expectedSecretVersion !== undefined && row.secretVersion !== expectedSecretVersion) {
      throw Errors.conflict("TELEPHONY_PROVIDER_ACCOUNT_VERSION_CHANGED", "The account credentials have rotated.");
    }
    const plaintext = this.encryption.decrypt({
      ciphertext: row.secretCiphertext,
      iv: row.secretIv,
      tag: row.secretTag,
      keyVersion: row.encryptionKeyVersion,
    }, telephonyProviderAccountSecretAad(orgId, id));
    if (row.providerKey !== "twilio") throw new Error("Unsupported stored telephony provider account.");
    return {
      id: row.id,
      orgId: row.orgId,
      provider: row.providerKey,
      secretVersion: row.secretVersion,
      credentials: parseTelephonyProviderCredentials(row.providerKey, plaintext),
    };
  }
}
