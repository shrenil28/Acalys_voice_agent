import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { phoneNumbers, telephonyProviderAccounts } from "../../common/db/schema.js";
import { phoneNumberSecretAad } from "../phone-numbers/phone-number-secret.js";
import { decryptTelephonyProviderAccount } from "./telephony-provider-account-store.js";
import type { TelephonyProviderCredentials } from "./telephony-provider-account.schemas.js";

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
 * The shape registration wrote into per-number envelopes. Not the account schema: that one is
 * strict and would start refusing historical rows the carrier paths have always accepted.
 */
const LegacyTwilioSecretSchema = z.object({
  accountSid: z.string().min(1),
  authToken: z.string().min(1),
});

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
    // Twilio is the only provider with a certified carrier adapter. Never hand another
    // provider's secret to a Twilio code path because it happens to parse.
    if (row.provider !== "twilio") return null;
    if (row.telephonyProviderAccountId !== null) return this.fromAccount(row, row.telephonyProviderAccountId);
    return this.fromLegacyEnvelope(row);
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
    "id" | "orgId" | "providerSecretCiphertext" | "providerSecretIv" | "providerSecretTag" | "providerSecretKeyVersion">,
): TelephonyProviderCredentials | null {
  if (!row.providerSecretCiphertext || !row.providerSecretIv || !row.providerSecretTag
    || row.providerSecretKeyVersion === null) {
    return null;
  }
  try {
    const parsed = LegacyTwilioSecretSchema.safeParse(JSON.parse(encryption.decrypt({
      ciphertext: row.providerSecretCiphertext,
      iv: row.providerSecretIv,
      tag: row.providerSecretTag,
      keyVersion: row.providerSecretKeyVersion,
    }, phoneNumberSecretAad(row.orgId, row.id))));
    return parsed.success
      ? { accountSid: parsed.data.accountSid, authToken: parsed.data.authToken }
      : null;
  } catch {
    return null;
  }
}
