import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../../common/crypto/encryption.service.js";
import { UnknownKeyVersionError } from "../../../common/crypto/encryption-keyring.js";
import { Database } from "../../../common/db/database.js";
import { organizationCredentials } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { credentialAad } from "../../credentials/credential.service.js";
import {
  platformEmbeddingCredential,
  unbilledEmbeddingCredential,
  type EmbeddingCredential,
  type EmbeddingProvider,
} from "./embedding-provider.js";

/**
 * Which account an organization's embeddings bill.
 *
 * Knowledge Base embeddings ran on the deployment's own OpenAI key for every organization,
 * on both paths that produce vectors -- ingestion and query. That was not an oversight when
 * it was written: there was no per-organization provider credential to use. Round 1 created
 * one, Round 2 decided which account a unit of work bills, Round 3A built the decryption
 * boundary, and this closes the same defect in the Knowledge Base domain.
 *
 * ## Why this resolves per call rather than freezing
 *
 * A Call freezes its accounts at admission because it must not change provider mid-sentence.
 * Ingestion and retrieval have no equivalent: each is a short unit of work that starts and
 * finishes against whatever the organization's configuration says right now. Freezing here
 * would mean a customer who rotates a key still bills the old account until some snapshot
 * expires, which is the opposite of what rotating a key is for.
 *
 * ## What is deliberately NOT per organization
 *
 * The model. Vectors are stored under a `modelKey` and a query must search the space its
 * chunks were written into. Making the model follow the account would orphan every vector an
 * organization had already stored the moment it brought its own key. Only who pays changes.
 */
@Injectable()
export class EmbeddingCredentialService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    /**
     * The deployment's own OpenAI account, passed in at wiring rather than read from global
     * configuration here. `env()` memoizes on first call, so a class that reaches for it is a
     * class whose fallback behaviour cannot be exercised -- and the fallback is exactly the
     * branch that decides whether Acalys or a customer pays.
     */
    private readonly platformAccount: string,
  ) {}

  /**
   * The credential `provider` should authenticate this organization's requests with.
   *
   * Asks the provider first, because a deployment can be configured with one that performs no
   * network call at all. Resolving an OpenAI account for it would refuse ingestion on a
   * deployment that never needed a key -- a failure with no defensible reason to give the
   * customer, since nothing was going to be billed either way.
   */
  async forProvider(provider: EmbeddingProvider, orgId: string): Promise<EmbeddingCredential> {
    if (provider.billingProviderKey === null) return unbilledEmbeddingCredential();
    return this.forOrganization(orgId);
  }

  /**
   * The credential this organization's embedding requests authenticate with.
   *
   * Order matches Round 2's selection policy exactly -- organization default, then the
   * platform account, then refusal -- because an organization that has configured a key for
   * `openai` has configured it for everything Acalys drives OpenAI for, and a Knowledge Base
   * quietly billing elsewhere would make the credential page a lie.
   */
  async forOrganization(orgId: string): Promise<EmbeddingCredential> {
    const [row] = await this.database.db.select({
      id: organizationCredentials.id,
      clientSecretCiphertext: organizationCredentials.clientSecretCiphertext,
      clientSecretIv: organizationCredentials.clientSecretIv,
      clientSecretTag: organizationCredentials.clientSecretTag,
      keyVersion: organizationCredentials.keyVersion,
      verificationStatus: organizationCredentials.verificationStatus,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.providerKey, "openai"),
      eq(organizationCredentials.isDefault, true),
      isNull(organizationCredentials.deletedAt),
    )).limit(1);

    if (row) {
      if (row.verificationStatus === "failed") {
        // The provider positively rejected this key. Falling back to the platform account
        // here would bill Acalys for work a customer configured against their own account,
        // and would hide a broken credential behind embeddings that keep succeeding.
        throw new ApiError(
          422,
          "PROVIDER_CREDENTIAL_REJECTED",
          "The organization's default OpenAI credential was rejected by the provider.",
          { providerKey: "openai" },
        );
      }
      const secret = await this.decrypt(orgId, row);
      return { secret: () => secret, accountKind: "organization", credentialId: row.id };
    }

    // No organization credential. The platform account is the compatibility path, not a
    // courtesy: every organization that predates Round 1 has none, and a policy without this
    // would stop ingestion and retrieval for all of them the moment it shipped.
    if (this.platformAccount.trim().length > 0) {
      return platformEmbeddingCredential(this.platformAccount);
    }

    throw new ApiError(
      503,
      "EMBEDDING_CREDENTIAL_UNAVAILABLE",
      "This deployment holds no usable OpenAI account for embeddings.",
      { providerKey: "openai" },
    );
  }

  /** Decrypt one organization credential. The only place this plaintext exists. */
  private async decrypt(
    orgId: string,
    row: {
      id: string;
      clientSecretCiphertext: string | null;
      clientSecretIv: string | null;
      clientSecretTag: string | null;
      keyVersion: number;
    },
  ): Promise<string> {
    if (!row.clientSecretCiphertext || !row.clientSecretIv || !row.clientSecretTag) {
      throw new ApiError(
        409,
        "PROVIDER_CREDENTIAL_INCOMPLETE",
        "The organization's OpenAI credential holds no secret to use.",
        { providerKey: "openai" },
      );
    }
    try {
      return this.encryption.decrypt({
        ciphertext: row.clientSecretCiphertext,
        iv: row.clientSecretIv,
        tag: row.clientSecretTag,
        keyVersion: row.keyVersion,
      }, credentialAad(orgId, row.id));
    } catch (cause) {
      // Neither branch carries the cause: a decrypt failure's message can quote ciphertext,
      // and these reach an ingestion failure reason stored on the File.
      if (cause instanceof UnknownKeyVersionError) {
        // The keyring no longer carries the version this row was sealed under. Refused
        // rather than fallen back from: the material is unreadable, and billing Acalys
        // instead would turn a key-management failure into a silent cost transfer.
        throw new ApiError(
          503,
          "PROVIDER_CREDENTIAL_KEY_VERSION_UNKNOWN",
          "The organization's OpenAI credential was sealed under a key version this deployment does not hold.",
          { providerKey: "openai" },
        );
      }
      throw new ApiError(
        503,
        "PROVIDER_CREDENTIAL_UNDECRYPTABLE",
        "The organization's OpenAI credential could not be decrypted.",
        { providerKey: "openai" },
      );
    }
  }
}
