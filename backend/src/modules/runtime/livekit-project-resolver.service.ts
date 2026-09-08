import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { UnknownKeyVersionError } from "../../common/crypto/encryption-keyring.js";
import { Database } from "../../common/db/database.js";
import { organizationCredentials } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { env } from "../../config/env.js";
import { credentialAad } from "../credentials/credential.service.js";
import { normalizeProjectUrl, servedProjectUrls } from "./livekit-project.js";

/**
 * Which LiveKit project an organization's rooms are created in.
 *
 * The deployment's own project unless the organization brought one. Resolved at PROVISIONING
 * and then frozen on the session, because a room cannot move between projects: a reconnecting
 * worker or a browser re-fetching its connection details must reach the same room, and reading
 * current configuration at that moment would send them to a server the room was never created
 * on. The symptom would be a participant that simply never arrives.
 *
 * ## The served check runs again here
 *
 * A project is refused when the credential is saved, which is where a customer can act on it.
 * It is checked AGAIN at provisioning because the two are separated by time: an operator can
 * remove a project from the served list after a credential naming it was stored. Trusting the
 * save-time check alone would then create rooms nothing answers -- exactly the silent failure
 * the save-time check exists to prevent.
 */

export type ResolvedLiveKitProject = {
  readonly url: string;
  readonly apiKey: string;
  /** Read at construction and held nowhere else. Never logged, never serialized. */
  readonly apiSecret: string;
  /** `platform` when the deployment's own project backs this organization. */
  readonly source: "organization" | "platform";
};

@Injectable()
export class LiveKitProjectResolver {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async forOrganization(orgId: string): Promise<ResolvedLiveKitProject> {
    const config = env();
    const [row] = await this.database.db.select({
      id: organizationCredentials.id,
      providerConfig: organizationCredentials.providerConfig,
      clientSecretCiphertext: organizationCredentials.clientSecretCiphertext,
      clientSecretIv: organizationCredentials.clientSecretIv,
      clientSecretTag: organizationCredentials.clientSecretTag,
      keyVersion: organizationCredentials.keyVersion,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.providerKey, "livekit"),
      eq(organizationCredentials.isDefault, true),
      isNull(organizationCredentials.deletedAt),
    )).limit(1);

    if (!row) {
      return {
        url: config.LIVEKIT_URL,
        apiKey: config.LIVEKIT_API_KEY,
        apiSecret: config.LIVEKIT_API_SECRET,
        source: "platform",
      };
    }

    const stored = (row.providerConfig ?? {}) as Record<string, string>;
    const url = normalizeProjectUrl(stored.url ?? "");
    const apiKey = stored.apiKey ?? "";
    if (url === "" || apiKey === "") {
      // A stored credential missing the half that is not secret. Refused rather than fallen
      // back from: silently using Acalys' project would put the organization's media somewhere
      // it did not ask for, and nothing would say so.
      throw new ApiError(
        500,
        "LIVEKIT_PROJECT_CREDENTIAL_INCOMPLETE",
        "The organization's LiveKit credential does not name a project.",
      );
    }

    if (!servedProjectUrls(config).has(url)) {
      // Served at save time, unserved now. Refusing is the only safe answer: a room created
      // here would never be joined, and falling back to the platform project would move the
      // organization's media without telling anyone.
      throw new ApiError(
        503,
        "LIVEKIT_PROJECT_NOT_SERVED",
        "This deployment no longer runs a media worker for the organization's LiveKit project.",
        { url },
      );
    }

    return { url, apiKey, apiSecret: this.decrypt(orgId, row), source: "organization" };
  }

  private decrypt(
    orgId: string,
    row: {
      id: string;
      clientSecretCiphertext: string | null;
      clientSecretIv: string | null;
      clientSecretTag: string | null;
      keyVersion: number;
    },
  ): string {
    if (!row.clientSecretCiphertext || !row.clientSecretIv || !row.clientSecretTag) {
      throw new ApiError(
        500,
        "LIVEKIT_PROJECT_CREDENTIAL_INCOMPLETE",
        "The organization's LiveKit credential holds no secret to use.",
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
      // No cause carried: a decrypt failure's message can quote ciphertext, and this reaches a
      // Call failure reason.
      throw new ApiError(
        503,
        cause instanceof UnknownKeyVersionError
          ? "LIVEKIT_PROJECT_KEY_VERSION_UNKNOWN"
          : "LIVEKIT_PROJECT_CREDENTIAL_UNDECRYPTABLE",
        "The organization's LiveKit credential could not be decrypted.",
      );
    }
  }
}
