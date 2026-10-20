import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { UnknownKeyVersionError } from "../../common/crypto/encryption-keyring.js";
import { Database } from "../../common/db/database.js";
import { organizationCredentials } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { env } from "../../config/env.js";
import { credentialAad } from "../credentials/credential.service.js";
import { normalizeProjectUrl, parseMediaRegion, servedProjectUrls, type MediaRegion } from "./livekit-project.js";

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
  /** The credential this project came from. Absent for the platform project. */
  readonly credentialId?: string;
  /**
   * Advances on every secret rotation, and only then -- migration 0057's trigger refuses a
   * bump without new ciphertext AND new ciphertext without a bump, exempting encryption-key
   * rotation, where the plaintext is unchanged and a cached client stays valid.
   *
   * It is therefore a sound generation marker for cached clients: same credential and same
   * version means the same signing material. `providerConfig` cannot drift underneath it
   * because the credential API has no update path -- create, rotate, verify, default, delete.
   */
  readonly secretVersion: number;
  /** Where the project's media servers are, as stated by whoever configured it; null when nobody said. */
  readonly mediaRegion: MediaRegion | null;
};

/** What a session froze about the account its room was created with. */
export type FrozenLiveKitProject = {
  readonly serverUrl: string | null;
  readonly source: "organization" | "platform" | null;
  readonly credentialId: string | null;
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
      secretVersion: organizationCredentials.secretVersion,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.providerKey, "livekit"),
      eq(organizationCredentials.isDefault, true),
      isNull(organizationCredentials.deletedAt),
    )).limit(1);

    if (!row) return this.platformProject();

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

    return {
      url,
      apiKey,
      apiSecret: this.decrypt(orgId, row),
      source: "organization",
      credentialId: row.id,
      secretVersion: row.secretVersion,
      mediaRegion: parseMediaRegion(stored.region),
    };
  }

  /**
   * The project a session already has a room in.
   *
   * Resolves the EXACT credential the session froze, org-scoped -- never the organization's
   * current default. A customer who changes their default project has not moved the rooms
   * already running in the old one, and consulting the current default would make a session
   * whose frozen truth is perfectly intact unreachable.
   *
   * Every way this can fail is explicit. Falling back to the current default or to the
   * platform project would sign with a key that has no authority over this room, or address a
   * server the room was never created on -- and in both cases the visible symptom is a
   * participant that never arrives rather than an error.
   */
  async forFrozenProject(orgId: string, frozen: FrozenLiveKitProject): Promise<ResolvedLiveKitProject> {
    // A session predating all of this froze nothing and lives in the deployment's project.
    if (frozen.source === null) {
      const project = frozen.serverUrl === null
        ? this.platformProject()
        : this.assertAddresses(this.platformProject(), frozen.serverUrl);
      return project;
    }

    if (frozen.source === "platform") {
      // Checked against the frozen URL even though no credential is involved: the platform
      // project comes from the environment, so an operator editing LIVEKIT_URL moves it with
      // no credential changing at all.
      return this.assertAddresses(this.platformProject(), frozen.serverUrl);
    }

    const [row] = await this.database.db.select({
      id: organizationCredentials.id,
      providerConfig: organizationCredentials.providerConfig,
      clientSecretCiphertext: organizationCredentials.clientSecretCiphertext,
      clientSecretIv: organizationCredentials.clientSecretIv,
      clientSecretTag: organizationCredentials.clientSecretTag,
      keyVersion: organizationCredentials.keyVersion,
      secretVersion: organizationCredentials.secretVersion,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.id, frozen.credentialId!),
      // Org-scoped, so one organization can never resolve another's credential by naming its id.
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.providerKey, "livekit"),
      isNull(organizationCredentials.deletedAt),
    )).limit(1);

    if (!row) {
      throw new ApiError(
        409,
        "LIVEKIT_PROJECT_CREDENTIAL_GONE",
        "The LiveKit credential this runtime session was provisioned against is no longer available.",
        { credentialId: frozen.credentialId },
      );
    }

    const stored = (row.providerConfig ?? {}) as Record<string, string>;
    const url = normalizeProjectUrl(stored.url ?? "");
    const apiKey = stored.apiKey ?? "";
    if (url === "" || apiKey === "") {
      throw new ApiError(500, "LIVEKIT_PROJECT_CREDENTIAL_INCOMPLETE",
        "The organization's LiveKit credential does not name a project.");
    }
    if (!servedProjectUrls(env()).has(url)) {
      throw new ApiError(503, "LIVEKIT_PROJECT_NOT_SERVED",
        "This deployment no longer runs a media worker for this session's LiveKit project.",
        { url });
    }

    return this.assertAddresses({
      url,
      apiKey,
      apiSecret: this.decrypt(orgId, row),
      source: "organization",
      credentialId: row.id,
      secretVersion: row.secretVersion,
      mediaRegion: parseMediaRegion(stored.region),
    }, frozen.serverUrl);
  }

  private platformProject(): ResolvedLiveKitProject {
    const config = env();
    return {
      url: config.LIVEKIT_URL,
      apiKey: config.LIVEKIT_API_KEY,
      apiSecret: config.LIVEKIT_API_SECRET,
      source: "platform",
      // The platform secret comes from the environment, which is read once per process, so
      // there is no version to advance and no cached client to invalidate.
      secretVersion: 0,
      mediaRegion: parseMediaRegion(config.LIVEKIT_MEDIA_REGION),
    };
  }

  /** The resolved project must still be where the room actually is. */
  private assertAddresses(project: ResolvedLiveKitProject, frozenUrl: string | null): ResolvedLiveKitProject {
    if (frozenUrl === null || project.url === frozenUrl) return project;
    throw new ApiError(
      409,
      "LIVEKIT_PROJECT_MOVED",
      "This runtime session's room was created on a different LiveKit server than its account now resolves to.",
      { expected: frozenUrl, resolved: project.url },
    );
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
