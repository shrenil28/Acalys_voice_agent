import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  auditEvents,
  phoneNumbers,
  providerCatalogEntries,
  telephonyOutboundTrunkBindings,
  telephonyProviderAccounts,
} from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { telephonyCredentialSpec, telephonySupports } from "../telephony/providers/telephony-provider-specs.js";
import {
  assertCarrierVerifierIsReal,
  CARRIER_CREDENTIAL_VERIFIER,
  carrierVerificationColumns,
  type CarrierCredentialVerifier,
  type CarrierCredentialVerificationOutcome,
} from "../telephony/providers/carrier-credential-verifier.js";
import { telephonyProviderAccountSecretAad } from "./telephony-provider-account-aad.js";
import { decryptTelephonyProviderAccount, insertTelephonyProviderAccount } from "./telephony-provider-account-store.js";
import {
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
    verificationStatus: row.verificationStatus,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    verificationCheckedAt: row.verificationCheckedAt?.toISOString() ?? null,
    verificationFailureCode: row.verificationFailureCode,
    secretRotatedAt: row.secretRotatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type ResolvedTelephonyProviderAccount = {
  id: string;
  orgId: string;
  provider: string;
  secretVersion: number;
  credentials: TelephonyProviderCredentials;
};

@Injectable()
export class TelephonyProviderAccountService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(CARRIER_CREDENTIAL_VERIFIER) private readonly verifier: CarrierCredentialVerifier,
  ) {}

  private assertCredentialValidationSupported(provider: string): void {
    if (
      !telephonySupports(provider, "carrierAccount")
      || !telephonySupports(provider, "credentialValidation")
      || !telephonyCredentialSpec(provider)
    ) {
      throw Errors.conflict(
        "TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE",
        "This deployment does not support credential operations for that telephony provider.",
      );
    }
  }

  private async assertNewAccountOperationsAvailable(provider: string): Promise<void> {
    const [catalogue] = await this.database.db.select({ enabled: providerCatalogEntries.enabled })
      .from(providerCatalogEntries)
      .where(and(
        eq(providerCatalogEntries.kind, "phone"),
        eq(providerCatalogEntries.providerKey, provider),
      )).limit(1);
    if (
      !telephonySupports(provider, "carrierAccount")
      || !telephonySupports(provider, "credentialValidation")
      || catalogue?.enabled !== true
    ) {
      throw Errors.conflict(
        "TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE",
        "This deployment has not certified account operations for that telephony provider.",
      );
    }
  }

  private async verifyCredentials(
    provider: string,
    credentials: TelephonyProviderCredentials,
  ): Promise<CarrierCredentialVerificationOutcome> {
    assertCarrierVerifierIsReal(this.verifier);
    return this.verifier.verify({ provider, credentials });
  }

  private rejectAuthoritativeFailure(
    outcome: CarrierCredentialVerificationOutcome,
    replacement: boolean,
  ): void {
    if (outcome.outcome !== "rejected") return;
    throw new ApiError(
      422,
      "TELEPHONY_PROVIDER_CREDENTIALS_REJECTED",
      replacement
        ? "The carrier rejected the replacement credentials, so the current credentials were left in place."
        : "The carrier rejected these credentials, so no account was created.",
      { failureCode: outcome.failureCode },
    );
  }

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
    await this.assertNewAccountOperationsAvailable(input.provider);
    const verification = await this.verifyCredentials(input.provider, input.credentials);
    this.rejectAuthoritativeFailure(verification, false);
    let id: string;
    try {
      id = await this.database.db.transaction(async (tx) => {
        const [catalogue] = await tx.select({ enabled: providerCatalogEntries.enabled })
          .from(providerCatalogEntries)
          .where(and(
            eq(providerCatalogEntries.kind, "phone"),
            eq(providerCatalogEntries.providerKey, input.provider),
          )).limit(1);
        if (
          !telephonySupports(input.provider, "carrierAccount")
          || !telephonySupports(input.provider, "credentialValidation")
          || catalogue?.enabled !== true
        ) {
          throw Errors.conflict(
            "TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE",
            "This deployment has not certified account operations for that telephony provider.",
          );
        }
        return insertTelephonyProviderAccount(tx, this.encryption, {
          orgId,
          provider: input.provider,
          name: input.name,
          credentials: input.credentials,
          actor: { type: "user", id: userId },
          requestId,
          origin: "api",
          verification,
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
    const [preRead] = await this.database.db.select().from(telephonyProviderAccounts)
      .where(and(
        eq(telephonyProviderAccounts.id, id),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1);
    if (!preRead) throw accountNotFound();
    if (input.provider !== preRead.providerKey) {
      throw Errors.conflict(
        "TELEPHONY_PROVIDER_ACCOUNT_PROVIDER_MISMATCH",
        "A telephony provider account cannot change provider during credential rotation.",
      );
    }
    // Existing-account lifecycle operations stay available when an operator pauses NEW
    // onboarding. Otherwise disabling a carrier would prevent replacement of a leaked token.
    this.assertCredentialValidationSupported(preRead.providerKey);
    const verification = await this.verifyCredentials(preRead.providerKey, input.credentials);
    this.rejectAuthoritativeFailure(verification, true);
    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(telephonyProviderAccounts)
        .where(and(
          eq(telephonyProviderAccounts.id, id),
          eq(telephonyProviderAccounts.orgId, orgId),
          isNull(telephonyProviderAccounts.deletedAt),
        )).limit(1).for("update");
      if (!existing) throw accountNotFound();
      if (existing.secretVersion !== preRead.secretVersion) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_CHANGED_DURING_ROTATION",
          "The account credentials changed while the replacement was being checked. Try again.",
        );
      }
      if (input.provider !== existing.providerKey) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_PROVIDER_MISMATCH",
          "A telephony provider account cannot change provider during credential rotation.",
        );
      }
      const credentialSpec = telephonyCredentialSpec(existing.providerKey);
      if (!telephonySupports(existing.providerKey, "carrierAccount") || !credentialSpec) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE",
          "This deployment no longer supports account operations for that telephony provider.",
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
        // A rotation is the one moment a stored document may move to the current schema.
        credentialSchemaVersion: credentialSpec.currentVersion,
        secretVersion: nextVersion,
        ...carrierVerificationColumns(verification),
        verificationNextAllowedAt: null,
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
        metadata: {
          provider: existing.providerKey,
          secretVersion: nextVersion,
          verification: verification.outcome,
          ...(verification.outcome === "inconclusive"
            ? { verificationFailureCode: verification.failureCode }
            : {}),
        },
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

  async verify(orgId: string, id: string, userId: string | undefined, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    // Reserve one probe slot under the account lock before making the outbound request. The
    // durable 30-second window works across API replicas and prevents concurrent fan-out.
    const preRead = await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.id, id),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1).for("update");
      if (!existing) throw accountNotFound();
      this.assertCredentialValidationSupported(existing.providerKey);
      const [reserved] = await tx.update(telephonyProviderAccounts).set({
        verificationNextAllowedAt: sql`clock_timestamp() + interval '30 seconds'`,
      }).where(and(
        eq(telephonyProviderAccounts.id, id),
        sql`(${telephonyProviderAccounts.verificationNextAllowedAt} IS NULL
          OR ${telephonyProviderAccounts.verificationNextAllowedAt} <= clock_timestamp())`,
      )).returning({ id: telephonyProviderAccounts.id });
      if (!reserved) {
        throw new ApiError(
          429,
          "TELEPHONY_PROVIDER_ACCOUNT_VERIFY_RATE_LIMITED",
          "Wait before checking this carrier account again.",
          { retryAfterSeconds: 30 },
        );
      }
      return existing;
    });
    const credentials = decryptTelephonyProviderAccount(this.encryption, preRead);
    const verification = await this.verifyCredentials(preRead.providerKey, credentials);

    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.id, id),
        eq(telephonyProviderAccounts.orgId, orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1).for("update");
      if (!existing) throw accountNotFound();
      if (existing.secretVersion !== preRead.secretVersion) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_CHANGED_DURING_VERIFICATION",
          "The account credentials changed while they were being checked. Try again.",
        );
      }
      // A transient outage is not contrary evidence about a credential version previously
      // accepted (or rejected) by the carrier. Preserve that authoritative state; the audit
      // event below still records that this particular re-check was inconclusive.
      const verificationUpdate = verification.outcome === "inconclusive"
        && existing.verificationStatus !== "unverified"
        ? {}
        : carrierVerificationColumns(verification);
      await tx.update(telephonyProviderAccounts).set({
        ...verificationUpdate,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(telephonyProviderAccounts.id, id));
      await tx.insert(auditEvents).values({
        id: newId("audit"), orgId, actorType: "user", actorId: userId,
        action: "telephony_provider_account.verified",
        resourceType: "telephony_provider_account", resourceId: id, requestId,
        metadata: {
          provider: existing.providerKey,
          secretVersion: existing.secretVersion,
          verification: verification.outcome,
          ...(verification.outcome !== "valid" ? { verificationFailureCode: verification.failureCode } : {}),
        },
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "telephony_provider_account.verification_checked",
        aggregateId: id,
        payload: {
          id, provider: existing.providerKey, secretVersion: existing.secretVersion,
          verification: verification.outcome,
        },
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
      // Referencing numbers take FOR SHARE on this row, so none can be added after this read.
      const [inUse] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
        eq(phoneNumbers.telephonyProviderAccountId, id),
        isNull(phoneNumbers.deprovisionedAt),
      )).limit(1);
      if (inUse) {
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_IN_USE",
          "Phone numbers still use this account. Delete them and let carrier teardown finish first.",
        );
      }
      const [outbound] = await tx.select({ id: telephonyOutboundTrunkBindings.id })
        .from(telephonyOutboundTrunkBindings).where(and(
          eq(telephonyOutboundTrunkBindings.telephonyProviderAccountId, id),
          isNull(telephonyOutboundTrunkBindings.deletedAt),
        )).limit(1);
      if (outbound) {
        // The account's credentials are the only authority able to remove the carrier trunk.
        throw Errors.conflict(
          "TELEPHONY_PROVIDER_ACCOUNT_IN_USE",
          "Outbound SIP configuration for this account is still being removed. Try again shortly.",
        );
      }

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
    if (!row) throw accountNotFound();
    if (expectedProvider !== undefined && row.providerKey !== expectedProvider) {
      throw Errors.conflict("TELEPHONY_PROVIDER_ACCOUNT_PROVIDER_MISMATCH", "The account belongs to a different provider.");
    }
    if (expectedSecretVersion !== undefined && row.secretVersion !== expectedSecretVersion) {
      throw Errors.conflict("TELEPHONY_PROVIDER_ACCOUNT_VERSION_CHANGED", "The account credentials have rotated.");
    }
    return {
      id: row.id,
      orgId: row.orgId,
      provider: row.providerKey,
      secretVersion: row.secretVersion,
      credentials: decryptTelephonyProviderAccount(this.encryption, row),
    };
  }
}
