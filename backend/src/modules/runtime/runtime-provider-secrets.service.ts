import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { UnknownKeyVersionError } from "../../common/crypto/encryption-keyring.js";
import { Database } from "../../common/db/database.js";
import { organizationCredentials } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { credentialAad } from "../credentials/credential.service.js";
import type { FrozenProviderAccount } from "../credentials/provider-account-resolver.service.js";
import { providerEntry } from "../provider-catalog/provider-registry.js";

/**
 * Turns a Call's frozen provider ACCOUNTS into the secrets its adapters actually drive.
 *
 * This is the only place a provider secret becomes plaintext, and it exists in the media
 * worker's process. The control plane decides WHICH account a Call bills (Round 2) and never
 * needs the key to do it; the worker is the only thing that has to talk to the provider.
 *
 * ## What must never happen to a value produced here
 *
 * A resolved secret is passed straight into an adapter constructor and held nowhere else. It
 * must never reach a log line, a transcript, a Call artifact, an audit row, the outbox, an
 * error message, or any HTTP response. Nothing in this file returns it in a shape that a
 * generic serializer would walk into: `RuntimeProviderSecrets` is a function, not a record, so
 * `JSON.stringify` of a session or an admission cannot sweep the keys up by accident.
 */

/**
 * The resolved secrets for one Call.
 *
 * Deliberately a lookup function rather than an object of keys. An object would be one
 * `console.log(secrets)` or one spread into a diagnostic away from disclosure, and this is
 * exactly the value where that costs a customer their provider account.
 */
export type RuntimeProviderSecrets = {
  /**
   * The secret to drive `providerKey` with, for this Call.
   *
   * Throws rather than returning empty: an adapter constructed with `""` fails later, at the
   * provider, with an authentication error that reads like the customer's key being bad.
   */
  forProvider(providerKey: string): string;
};

/** The deployment's own provider accounts. Read once, in the worker, at construction. */
export type PlatformProviderKeys = {
  readonly openai: string;
  readonly deepgram: string;
};

@Injectable()
export class RuntimeProviderSecretsService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * Resolve every account this Call may need, once, before the session starts.
   *
   * Eager rather than lazy on purpose. A key that cannot be resolved should stop the Call
   * before a caller is connected, not part-way through a sentence when the voice adapter first
   * needs it -- which is the same reasoning that puts `assertExecutablePipeline` at admission.
   *
   * Only ORGANIZATION accounts are read from the database; platform accounts are already in
   * this process's configuration. A Call that brings no organization credential therefore
   * performs no query at all.
   */
  async resolve(
    orgId: string,
    accounts: ReadonlyArray<FrozenProviderAccount>,
    platform: PlatformProviderKeys,
  ): Promise<RuntimeProviderSecrets> {
    const resolved = new Map<string, string>();

    for (const account of accounts) {
      if (account.source !== "organization") continue;
      resolved.set(account.providerKey, await this.decryptCredential(orgId, account));
    }

    const platformKeyFor = (providerKey: string): string | undefined => {
      const frozen = accounts.find((account) => account.providerKey === providerKey);
      // A frozen platform entry names the account explicitly. Anything not frozen -- the
      // managed `acalys` voice, or any provider on a Call admitted before Round 2 -- falls back
      // to what the registry says backs it, which is how a legacy Call keeps running unchanged.
      const platformAccount = frozen?.source === "platform"
        ? frozen.platformAccount
        : providerEntry(providerKey)?.platformAccount;
      if (!platformAccount) return undefined;
      const key = platformAccount === "openai" ? platform.openai : platform.deepgram;
      return key.trim().length > 0 ? key : undefined;
    };

    return {
      forProvider(providerKey: string): string {
        const organization = resolved.get(providerKey);
        if (organization !== undefined) return organization;
        const platformSecret = platformKeyFor(providerKey);
        if (platformSecret !== undefined) return platformSecret;
        throw new ApiError(
          500,
          "RUNTIME_PROVIDER_SECRET_UNAVAILABLE",
          "This runtime holds no usable account for a provider the Call requires.",
          // The provider name only. This reaches a Call failure reason.
          { providerKey },
        );
      },
    };
  }

  /**
   * Decrypt one organization credential, in this process and nowhere else.
   *
   * The frozen reference names a credential id, not a secret version to read back -- superseded
   * material is never retained, so there is nothing older to fetch. A rotation performed during
   * a Call therefore takes effect on the next provider connection, which is the point of
   * rotating a compromised key, and the resolution still records the version admitted under.
   */
  private async decryptCredential(orgId: string, account: FrozenProviderAccount): Promise<string> {
    if (account.source !== "organization") throw new Error("not an organization account");
    const [row] = await this.database.db.select({
      id: organizationCredentials.id,
      clientSecretCiphertext: organizationCredentials.clientSecretCiphertext,
      clientSecretIv: organizationCredentials.clientSecretIv,
      clientSecretTag: organizationCredentials.clientSecretTag,
      keyVersion: organizationCredentials.keyVersion,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.id, account.credentialId),
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.providerKey, account.providerKey),
      isNull(organizationCredentials.deletedAt),
    )).limit(1);

    if (!row) {
      // Deleted between admission and execution. Refused rather than silently falling back to
      // the platform account: a customer who revoked a key must not have Acalys quietly bill
      // its own account for the traffic instead.
      throw new ApiError(
        409,
        "RUNTIME_PROVIDER_CREDENTIAL_GONE",
        "The provider credential this Call was admitted against is no longer available.",
        { providerKey: account.providerKey },
      );
    }

    try {
      return this.encryption.decrypt({
        ciphertext: row.clientSecretCiphertext,
        iv: row.clientSecretIv,
        tag: row.clientSecretTag,
        keyVersion: row.keyVersion,
      }, credentialAad(orgId, row.id));
    } catch (error) {
      // Neither branch carries the cause. A decrypt failure's message can quote ciphertext, and
      // this value reaches a Call failure reason.
      if (error instanceof UnknownKeyVersionError) {
        throw new ApiError(
          500,
          "RUNTIME_PROVIDER_CREDENTIAL_KEY_UNAVAILABLE",
          "This runtime does not hold the encryption key the provider credential was written under.",
          { providerKey: account.providerKey },
        );
      }
      throw new ApiError(
        500,
        "RUNTIME_PROVIDER_CREDENTIAL_UNDECRYPTABLE",
        "The provider credential this Call was admitted against could not be decrypted.",
        { providerKey: account.providerKey },
      );
    }
  }
}
