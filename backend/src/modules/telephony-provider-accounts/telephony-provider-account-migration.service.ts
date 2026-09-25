import { Injectable } from "@nestjs/common";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, phoneNumbers } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { decryptLegacyPhoneNumberSecret } from "./telephony-carrier-credential-resolver.js";
import { adoptTelephonyProviderAccount } from "./telephony-provider-account-store.js";
import { providersSupporting, telephonyCredentialSpec } from "../telephony/providers/telephony-provider-specs.js";

export type LegacyCredentialPreflight = {
  /** Active registrations of an adoptable provider still holding a private envelope. What `migrate` moves. */
  readonly migratable: number;
  /** Deleted registrations whose teardown still needs their envelope. Left to finish as they are. */
  readonly awaitingTeardown: number;
  /** Historical rows for providers without a carrier adapter. No carrier path reads them. */
  readonly unsupportedProvider: number;
  /** Active registrations already authenticating through an account. */
  readonly linked: number;
};

export type LegacyCredentialSkipReason =
  | "no_longer_eligible"
  | "credentials_unreadable"
  | "credentials_incompatible";

export type LegacyCredentialMigrationOutcome =
  | {
      readonly kind: "migrated";
      readonly phoneNumberId: string;
      readonly accountId: string;
      readonly accountCreated: boolean;
    }
  | { readonly kind: "skipped"; readonly phoneNumberId: string; readonly reason: LegacyCredentialSkipReason };

export type LegacyCredentialMigrationSummary = {
  scanned: number;
  migrated: number;
  accountsCreated: number;
  accountsReused: number;
  skipped: Record<LegacyCredentialSkipReason, number>;
};

/** Providers that hold carrier accounts AND ever wrote per-number envelopes. */
function adoptableProviders(): string[] {
  return providersSupporting("carrierAccount")
    .filter((provider) => telephonyCredentialSpec(provider)?.legacyPhoneNumberEnvelope !== undefined);
}

const eligible = (): SQL => and(
  eq(phoneNumbers.registrationStatus, "requires_setup"),
  inArray(phoneNumbers.provider, adoptableProviders()),
  isNull(phoneNumbers.deletedAt),
  isNull(phoneNumbers.telephonyProviderAccountId),
  isNotNull(phoneNumbers.providerSecretCiphertext),
)!;

/**
 * Moves per-number carrier envelopes onto telephony provider accounts.
 *
 * One number per transaction: decrypt what the carrier paths read today, find or create the
 * account holding exactly those credentials, and swap the number's credential source in a
 * single UPDATE -- so every reader sees either the old envelope or the account, never neither.
 * A number that cannot be proven readable and account-compatible is skipped and keeps working
 * exactly as before. Re-running is safe: migrated numbers are no longer eligible.
 *
 * Numbers already awaiting teardown are left alone. Their envelope is the authority the
 * deprovision worker is using right now; moving it mid-teardown gains nothing.
 */
@Injectable()
export class TelephonyProviderAccountMigrationService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async preflight(orgId?: string): Promise<LegacyCredentialPreflight> {
    const scope = orgId ? sql`AND org_id = ${orgId}` : sql``;
    const providers = adoptableProviders();
    const adoptable = providers.length === 0
      ? sql`false`
      : sql`provider IN (${sql.join(providers.map((provider) => sql`${provider}`), sql`, `)})`;
    const rows = await this.database.db.execute(sql`
      SELECT
        count(*) FILTER (
          WHERE ${adoptable} AND deleted_at IS NULL AND provider_secret_ciphertext IS NOT NULL
        )::int AS "migratable",
        count(*) FILTER (
          WHERE deleted_at IS NOT NULL AND deprovisioned_at IS NULL AND provider_secret_ciphertext IS NOT NULL
        )::int AS "awaitingTeardown",
        count(*) FILTER (
          WHERE NOT ${adoptable} AND deleted_at IS NULL AND provider_secret_ciphertext IS NOT NULL
        )::int AS "unsupportedProvider",
        count(*) FILTER (
          WHERE deleted_at IS NULL AND telephony_provider_account_id IS NOT NULL
        )::int AS "linked"
      FROM phone_numbers
      WHERE registration_status = 'requires_setup' ${scope}
    `) as unknown as LegacyCredentialPreflight[];
    return rows[0]!;
  }

  /** Scans every eligible number once, in id order, in batches. */
  async migrateAll(input: { orgId?: string; batchSize?: number } = {}): Promise<LegacyCredentialMigrationSummary> {
    const summary: LegacyCredentialMigrationSummary = {
      scanned: 0,
      migrated: 0,
      accountsCreated: 0,
      accountsReused: 0,
      skipped: { no_longer_eligible: 0, credentials_unreadable: 0, credentials_incompatible: 0 },
    };
    const batchSize = input.batchSize ?? 100;
    let after: string | undefined;
    for (;;) {
      const filters = [eligible()];
      if (input.orgId) filters.push(eq(phoneNumbers.orgId, input.orgId));
      if (after) filters.push(gt(phoneNumbers.id, after));
      const batch = await this.database.db.select({ id: phoneNumbers.id }).from(phoneNumbers)
        .where(and(...filters)).orderBy(asc(phoneNumbers.id)).limit(batchSize);
      if (batch.length === 0) return summary;
      for (const { id } of batch) {
        const outcome = await this.migrateOne(id);
        summary.scanned += 1;
        if (outcome.kind === "skipped") {
          summary.skipped[outcome.reason] += 1;
          continue;
        }
        summary.migrated += 1;
        if (outcome.accountCreated) summary.accountsCreated += 1;
        else summary.accountsReused += 1;
      }
      after = batch[batch.length - 1]!.id;
    }
  }

  async migrateOne(phoneNumberId: string): Promise<LegacyCredentialMigrationOutcome> {
    return this.database.db.transaction(async (tx) => {
      // Re-checked under the row lock: a concurrent delete or migration wins cleanly.
      const [row] = await tx.select().from(phoneNumbers)
        .where(and(eq(phoneNumbers.id, phoneNumberId), eligible()))
        .limit(1).for("update");
      if (!row) return { kind: "skipped" as const, phoneNumberId, reason: "no_longer_eligible" as const };

      const legacy = decryptLegacyPhoneNumberSecret(this.encryption, row);
      if (!legacy) return { kind: "skipped" as const, phoneNumberId, reason: "credentials_unreadable" as const };
      // The account reader is stricter than the legacy one. Adopting a document it would later
      // refuse would turn a working number into one whose webhook is always rejected.
      const credentialSpec = telephonyCredentialSpec(row.provider)!;
      const compatible = credentialSpec.versions[credentialSpec.currentVersion]!.safeParse(legacy);
      if (!compatible.success) {
        return { kind: "skipped" as const, phoneNumberId, reason: "credentials_incompatible" as const };
      }

      const { accountId, created } = await adoptTelephonyProviderAccount(tx, this.encryption, {
        orgId: row.orgId,
        provider: row.provider,
        credentials: compatible.data,
        actor: { type: "system" },
        origin: "legacy_migration",
      });
      await tx.update(phoneNumbers).set({
        telephonyProviderAccountId: accountId,
        providerSecretCiphertext: null,
        providerSecretIv: null,
        providerSecretTag: null,
        providerSecretKeyVersion: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(phoneNumbers.id, phoneNumberId));
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: row.orgId,
        actorType: "system",
        actorId: null,
        action: "phone_number.provider_account_adopted",
        resourceType: "phone_number",
        resourceId: phoneNumberId,
        metadata: { providerAccountId: accountId, accountCreated: created },
      });
      await emitPlatformEvent(tx, {
        orgId: row.orgId,
        type: "phone_number.provider_account_adopted",
        aggregateId: phoneNumberId,
        payload: { id: phoneNumberId, providerAccountId: accountId },
      });
      return { kind: "migrated" as const, phoneNumberId, accountId, accountCreated: created };
    });
  }
}
