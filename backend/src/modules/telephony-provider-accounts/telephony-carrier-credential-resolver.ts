import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { phoneNumbers, telephonyProviderAccounts } from "../../common/db/schema.js";
import { phoneNumberSecretAad } from "../phone-numbers/phone-number-secret.js";
import { decryptTelephonyProviderAccount } from "./telephony-provider-account-store.js";
import {
  telephonyCredentialSpec,
  type TelephonyProviderCredentials,
} from "../telephony/providers/telephony-provider-specs.js";

export type PhoneNumberCredentialSource = Pick<typeof phoneNumbers.$inferSelect,
  | "id" | "orgId" | "provider" | "telephonyProviderAccountId"
  | "providerSecretCiphertext" | "providerSecretIv" | "providerSecretTag" | "providerSecretKeyVersion">;

export type ResolvedCarrierCredentials =
  | {
      readonly source: "account";
      readonly accountId: string;
      readonly secretVersion: number;
      readonly credentials: TelephonyProviderCredentials;
    }
  | { readonly source: "legacy"; readonly credentials: TelephonyProviderCredentials };

/**
 * The one place carrier paths turn a phone-number registration into carrier credentials.
 *
 * A registration references a telephony provider account, or -- until migrated -- still holds
 * the private envelope it was imported with. The database makes those mutually exclusive, so
 * there is never a choice between two answers. Every failure is the same `null`: the carrier
 * webhook must not become an oracle, and a decrypt error's message can quote ciphertext.
 */
@Injectable()
export class TelephonyCarrierCredentialResolver {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async resolve(row: PhoneNumberCredentialSource): Promise<ResolvedCarrierCredentials | null> {
    // Only a provider whose registry entry holds carrier accounts has credentials to resolve.
    // Another provider's secret is never handed to a path because it happens to parse.
    if (!telephonyCredentialSpec(row.provider)) return null;
    if (row.telephonyProviderAccountId !== null) return this.fromAccount(row, row.telephonyProviderAccountId);
    return this.fromLegacyEnvelope(row);
  }

  /**
   * A carrier account's credentials by the account itself, for account-level work (usage and
   * invoice reconciliation) that no single number stands for. Same rules: tenant- and
   * provider-bound, never a deleted account, and every failure is `null`.
   */
  async resolveAccount(orgId: string, provider: string, accountId: string): Promise<ResolvedCarrierCredentials | null> {
    if (!telephonyCredentialSpec(provider)) return null;
    return this.fromAccount({ orgId, provider } as PhoneNumberCredentialSource, accountId);
  }

  private async fromAccount(
    row: PhoneNumberCredentialSource,
    accountId: string,
  ): Promise<ResolvedCarrierCredentials | null> {
    // Deleted accounts are unreachable here by construction: deletion is refused while any
    // number that has not finished teardown references the account.
    const [account] = await this.database.db.select().from(telephonyProviderAccounts).where(and(
      eq(telephonyProviderAccounts.id, accountId),
      eq(telephonyProviderAccounts.orgId, row.orgId),
      eq(telephonyProviderAccounts.providerKey, row.provider),
      isNull(telephonyProviderAccounts.deletedAt),
    )).limit(1);
    if (!account) return null;
    try {
      return {
        source: "account",
        accountId: account.id,
        secretVersion: account.secretVersion,
        credentials: decryptTelephonyProviderAccount(this.encryption, account),
      };
    } catch {
      return null;
    }
  }

  private fromLegacyEnvelope(row: PhoneNumberCredentialSource): ResolvedCarrierCredentials | null {
    const credentials = decryptLegacyPhoneNumberSecret(this.encryption, row);
    return credentials ? { source: "legacy", credentials } : null;
  }
}

/** Also used by the migration, which must read exactly what the carrier paths would read. */
export function decryptLegacyPhoneNumberSecret(
  encryption: EncryptionService,
  row: Pick<PhoneNumberCredentialSource,
    | "id" | "orgId" | "provider"
    | "providerSecretCiphertext" | "providerSecretIv" | "providerSecretTag" | "providerSecretKeyVersion">,
): TelephonyProviderCredentials | null {
  const reader = telephonyCredentialSpec(row.provider)?.legacyPhoneNumberEnvelope;
  if (!reader) return null;
  if (!row.providerSecretCiphertext || !row.providerSecretIv || !row.providerSecretTag
    || row.providerSecretKeyVersion === null) {
    return null;
  }
  try {
    const parsed = reader.safeParse(JSON.parse(encryption.decrypt({
      ciphertext: row.providerSecretCiphertext,
      iv: row.providerSecretIv,
      tag: row.providerSecretTag,
      keyVersion: row.providerSecretKeyVersion,
    }, phoneNumberSecretAad(row.orgId, row.id))));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
