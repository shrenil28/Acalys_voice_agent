import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { EncryptionService } from "../../common/crypto/encryption.service.js";
import { lockTextKeys, telephonyProviderAccountAdoptionKey } from "../../common/db/advisory-lock.js";
import type { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { auditEvents, telephonyProviderAccounts } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import {
  telephonyCredentialSpec,
  telephonyProviderSpec,
  telephonySupports,
} from "../telephony/providers/telephony-provider-specs.js";
import { telephonyProviderAccountSecretAad } from "./telephony-provider-account-aad.js";
import {
  normalizeTelephonyProviderAccountName,
  parseTelephonyProviderCredentials,
  type TelephonyProviderCredentials,
} from "./telephony-provider-account.schemas.js";
import {
  carrierVerificationColumns,
  type CarrierCredentialVerificationOutcome,
} from "../telephony/providers/carrier-credential-verifier.js";

/**
 * Transactional primitives shared by the account API, phone-number registration and the
 * legacy-credential migration. They take the caller's transaction so an account and the number
 * that references it commit or roll back together.
 */

export type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
export type TelephonyProviderAccountRow = typeof telephonyProviderAccounts.$inferSelect;
export type TelephonyAccountActor =
  | { readonly type: "user"; readonly id: string }
  | { readonly type: "api_key"; readonly id: string }
  | { readonly type: "system" };

/** Throws on any decrypt or shape failure; callers decide how much of that to reveal. */
export function decryptTelephonyProviderAccount(
  encryption: EncryptionService,
  row: Pick<TelephonyProviderAccountRow,
    | "id" | "orgId" | "providerKey" | "credentialSchemaVersion"
    | "secretCiphertext" | "secretIv" | "secretTag" | "encryptionKeyVersion">,
): TelephonyProviderCredentials {
  if (!row.secretCiphertext || !row.secretIv || !row.secretTag || row.encryptionKeyVersion === null) {
    throw new Error("Telephony provider account has no credential envelope.");
  }
  const plaintext = encryption.decrypt({
    ciphertext: row.secretCiphertext,
    iv: row.secretIv,
    tag: row.secretTag,
    keyVersion: row.encryptionKeyVersion,
  }, telephonyProviderAccountSecretAad(row.orgId, row.id));
  return parseTelephonyProviderCredentials(row.providerKey, row.credentialSchemaVersion, plaintext);
}

export async function insertTelephonyProviderAccount(
  tx: Transaction,
  encryption: EncryptionService,
  input: {
    orgId: string;
    provider: string;
    name: string;
    credentials: TelephonyProviderCredentials;
    actor: TelephonyAccountActor;
    requestId?: string;
    origin: "api" | "phone_number_registration" | "legacy_migration";
    verification?: CarrierCredentialVerificationOutcome;
  },
): Promise<string> {
  const credentialSpec = telephonyCredentialSpec(input.provider);
  if (!telephonySupports(input.provider, "carrierAccount") || !credentialSpec) {
    throw new Error(`Telephony provider ${input.provider} does not accept new carrier accounts.`);
  }
  const id = newId("telephonyProviderAccount");
  const encrypted = encryption.encrypt(
    JSON.stringify(input.credentials),
    telephonyProviderAccountSecretAad(input.orgId, id),
  );
  await tx.insert(telephonyProviderAccounts).values({
    id,
    orgId: input.orgId,
    createdByUserId: input.actor.type === "user" ? input.actor.id : null,
    providerKey: input.provider,
    name: input.name,
    normalizedName: normalizeTelephonyProviderAccountName(input.name),
    secretCiphertext: encrypted.ciphertext,
    secretIv: encrypted.iv,
    secretTag: encrypted.tag,
    encryptionKeyVersion: encrypted.keyVersion,
    credentialSchemaVersion: credentialSpec.currentVersion,
    ...(input.verification ? carrierVerificationColumns(input.verification) : {}),
  });
  await tx.insert(auditEvents).values({
    id: newId("audit"),
    orgId: input.orgId,
    actorType: input.actor.type,
    actorId: input.actor.type === "system" ? null : input.actor.id,
    action: "telephony_provider_account.created",
    resourceType: "telephony_provider_account",
    resourceId: id,
    requestId: input.requestId,
    metadata: {
      provider: input.provider,
      name: input.name,
      secretVersion: 1,
      origin: input.origin,
      ...(input.verification ? { verification: input.verification.outcome } : {}),
      ...(input.verification?.outcome === "inconclusive"
        ? { verificationFailureCode: input.verification.failureCode }
        : {}),
    },
  });
  await emitPlatformEvent(tx, {
    orgId: input.orgId,
    type: "telephony_provider_account.created",
    aggregateId: id,
    payload: { id, provider: input.provider, name: input.name, secretVersion: 1 },
  });
  return id;
}

/**
 * Lock an active account for a number that is about to reference it.
 *
 * FOR SHARE conflicts with the FOR UPDATE taken by rotation and deletion, so an account cannot
 * be deleted between this check and the referencing write; a deletion that won the race is
 * re-evaluated against `deleted_at IS NULL` and the account is reported absent.
 */
export async function lockTelephonyProviderAccountForUse(
  tx: Transaction,
  input: { orgId: string; accountId: string; provider: string },
): Promise<TelephonyProviderAccountRow | undefined> {
  const [row] = await tx.select().from(telephonyProviderAccounts).where(and(
    eq(telephonyProviderAccounts.id, input.accountId),
    eq(telephonyProviderAccounts.orgId, input.orgId),
    eq(telephonyProviderAccounts.providerKey, input.provider),
    isNull(telephonyProviderAccounts.deletedAt),
  )).limit(1).for("share");
  return row;
}

function credentialDigest(credentials: TelephonyProviderCredentials): Buffer {
  const canonical = JSON.stringify(Object.entries(credentials).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(canonical).digest();
}

/** Persist a probe verdict only when an active account still holds exactly those credentials. */
export async function recordMatchingTelephonyProviderAccountVerification(
  tx: Transaction,
  encryption: EncryptionService,
  input: {
    orgId: string;
    provider: string;
    credentials: TelephonyProviderCredentials;
    verification: CarrierCredentialVerificationOutcome;
    actor: TelephonyAccountActor;
    requestId?: string;
    origin: "phone_number_registration";
  },
): Promise<string | null> {
  await lockTextKeys(tx, [telephonyProviderAccountAdoptionKey(input.orgId, input.provider)]);
  const wanted = credentialDigest(input.credentials);
  const candidates = await tx.select({ id: telephonyProviderAccounts.id })
    .from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.orgId, input.orgId),
      eq(telephonyProviderAccounts.providerKey, input.provider),
      isNull(telephonyProviderAccounts.deletedAt),
    )).orderBy(telephonyProviderAccounts.createdAt, telephonyProviderAccounts.id);

  for (const candidate of candidates) {
    const [locked] = await tx.select().from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.id, candidate.id),
      isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1).for("update");
    if (!locked) continue;
    try {
      const held = decryptTelephonyProviderAccount(encryption, locked);
      if (!timingSafeEqual(credentialDigest(held), wanted)) continue;
    } catch {
      continue;
    }
    await tx.update(telephonyProviderAccounts).set({
      ...carrierVerificationColumns(input.verification),
      updatedAt: sql`clock_timestamp()`,
    }).where(eq(telephonyProviderAccounts.id, locked.id));
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId: input.orgId,
      actorType: input.actor.type,
      actorId: input.actor.type === "system" ? null : input.actor.id,
      action: "telephony_provider_account.verified",
      resourceType: "telephony_provider_account", resourceId: locked.id,
      requestId: input.requestId,
      metadata: {
        provider: input.provider,
        secretVersion: locked.secretVersion,
        verification: input.verification.outcome,
        ...(input.verification.outcome !== "valid"
          ? { verificationFailureCode: input.verification.failureCode }
          : {}),
        origin: input.origin,
      },
    });
    await emitPlatformEvent(tx, {
      orgId: input.orgId,
      type: "telephony_provider_account.verification_checked",
      aggregateId: locked.id,
      payload: {
        id: locked.id,
        provider: input.provider,
        secretVersion: locked.secretVersion,
        verification: input.verification.outcome,
      },
    });
    return locked.id;
  }
  return null;
}

/**
 * Find the active account holding EXACTLY these credentials, or create one.
 *
 * Exact equality, not "same carrier account identifier": two registrations naming one Twilio
 * account with different tokens are two different authorities today (one of them may be stale),
 * and merging them would silently change which token authenticates a live number. Keeping them
 * apart preserves behaviour; an operator can consolidate by rotating and re-registering.
 */
export async function adoptTelephonyProviderAccount(
  tx: Transaction,
  encryption: EncryptionService,
  input: {
    orgId: string;
    provider: string;
    credentials: TelephonyProviderCredentials;
    actor: TelephonyAccountActor;
    requestId?: string;
    origin: "phone_number_registration" | "legacy_migration";
    verification?: CarrierCredentialVerificationOutcome;
  },
): Promise<{
  accountId: string;
  created: boolean;
  verificationStatus: "unverified" | "verified" | "failed";
}> {
  await lockTextKeys(tx, [telephonyProviderAccountAdoptionKey(input.orgId, input.provider)]);
  const wanted = credentialDigest(input.credentials);
  const active = await tx.select().from(telephonyProviderAccounts).where(and(
    eq(telephonyProviderAccounts.orgId, input.orgId),
    eq(telephonyProviderAccounts.providerKey, input.provider),
    isNull(telephonyProviderAccounts.deletedAt),
  )).orderBy(telephonyProviderAccounts.createdAt, telephonyProviderAccounts.id);

  for (const account of active) {
    let held: TelephonyProviderCredentials;
    try {
      held = decryptTelephonyProviderAccount(encryption, account);
    } catch {
      // An unreadable account cannot be proven equal, so it is never adopted.
      continue;
    }
    if (timingSafeEqual(credentialDigest(held), wanted)) {
      const [locked] = await tx.select().from(telephonyProviderAccounts).where(and(
        eq(telephonyProviderAccounts.id, account.id),
        eq(telephonyProviderAccounts.orgId, input.orgId),
        isNull(telephonyProviderAccounts.deletedAt),
      )).limit(1).for("update");
      if (locked) {
        // A successful inline probe can safely upgrade a migrated/previously failed account.
        // An outage does not downgrade a verdict earned by an earlier successful probe.
        if (input.verification?.outcome === "valid" && locked.verificationStatus !== "verified") {
          await tx.update(telephonyProviderAccounts).set({
            ...carrierVerificationColumns(input.verification),
            updatedAt: sql`clock_timestamp()`,
          }).where(eq(telephonyProviderAccounts.id, locked.id));
          await tx.insert(auditEvents).values({
            id: newId("audit"), orgId: input.orgId,
            actorType: input.actor.type,
            actorId: input.actor.type === "system" ? null : input.actor.id,
            action: "telephony_provider_account.verified",
            resourceType: "telephony_provider_account", resourceId: locked.id,
            requestId: input.requestId,
            metadata: {
              provider: input.provider,
              secretVersion: locked.secretVersion,
              verification: "valid",
              origin: input.origin,
            },
          });
          await emitPlatformEvent(tx, {
            orgId: input.orgId,
            type: "telephony_provider_account.verification_checked",
            aggregateId: locked.id,
            payload: {
              id: locked.id,
              provider: input.provider,
              secretVersion: locked.secretVersion,
              verification: "valid",
            },
          });
        }
        return {
          accountId: account.id,
          created: false,
          verificationStatus: input.verification?.outcome === "valid"
            ? "verified" as const
            : locked.verificationStatus,
        };
      }
    }
  }

  // Explicit API creation does not take the adoption lock, so a chosen name can still be taken
  // concurrently; each attempt runs in a savepoint and moves on to the next free name.
  const used = new Set(active.map((account) => account.normalizedName));
  const base = `${telephonyProviderSpec(input.provider)?.displayName ?? input.provider} account`;
  let ordinal = 1;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let name = ordinal === 1 ? base : `${base} ${ordinal}`;
    while (used.has(normalizeTelephonyProviderAccountName(name))) {
      ordinal += 1;
      name = `${base} ${ordinal}`;
    }
    try {
      const accountId = await tx.transaction((savepoint) => insertTelephonyProviderAccount(savepoint, encryption, {
        ...input,
        name,
      }));
      return {
        accountId,
        created: true,
        verificationStatus: input.verification?.outcome === "valid"
          ? "verified" as const
          : input.verification?.outcome === "rejected"
            ? "failed" as const
            : "unverified" as const,
      };
    } catch (error) {
      if (!isPostgresConstraint(error, "23505", "telephony_provider_accounts_org_provider_name_uidx")) throw error;
      used.add(normalizeTelephonyProviderAccountName(name));
    }
  }
  throw new Error("Could not allocate a telephony provider account name.");
}
