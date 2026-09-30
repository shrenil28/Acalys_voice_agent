import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { auditEvents, organizationCredentials, toolDrafts, tools } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import type { CreateCredentialInput, RotateCredentialInput } from "./credential.schemas.js";
import {
  CUSTOM_HTTP_PROVIDER,
  capabilitiesFor,
  familiesWithCapability,
  providersWithCapability,
  type CredentialCapability,
  type CredentialFamily,
  type CredentialKind,
} from "./credential-policy.js";
import {
  OfflineProviderCredentialVerifier,
  PROVIDER_CREDENTIAL_VERIFIER,
  type ProviderCredentialVerifier,
  type ProviderVerificationOutcome,
} from "./provider-credential-verifier.js";
import { UnknownKeyVersionError } from "../../common/crypto/encryption-keyring.js";
import { env } from "../../config/env.js";
import { assertProjectIsServed, MEDIA_REGIONS, parseMediaRegion, servedProjectUrls } from "../runtime/livekit-project.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";

function normalizeCredentialName(value: string): string {
  return value.trim().normalize("NFKC").toLowerCase();
}

/**
 * Shared so the runtime decrypts with exactly the same binding. A second definition that
 * drifted would either fail to decrypt or, worse, decrypt something it should not.
 */
export function credentialAad(orgId: string, credentialId: string): string {
  return `acalys:credential:${orgId}:${credentialId}:client-secret`;
}

/**
 * The safe projection of a credential.
 *
 * No ciphertext, IV, tag or key version: those are storage details of a secret, and a reader
 * that never needs them cannot leak them. `hasClientSecret` reports presence only, which is
 * all a client can act on.
 *
 * Capabilities are derived here rather than read from a column, so what the API reports and
 * what the service enforces come from the same policy and cannot drift.
 */
function serialize(row: typeof organizationCredentials.$inferSelect) {
  const family = row.family as CredentialFamily;
  const kind = row.kind as CredentialKind;
  return {
    id: row.id,
    name: row.name,
    family,
    providerKey: row.providerKey,
    kind,
    capabilities: capabilitiesFor({ family, providerKey: row.providerKey, kind }),
    encryptionEnabled: row.encryptionEnabled,
    // OAuth2-only configuration. Null for the other kinds rather than an empty string, which
    // would read as "configured with nothing".
    tokenUrl: row.tokenUrl,
    clientId: row.clientId,
    scope: row.scope,
    // Provider-only fields, null for server_auth rather than a default-shaped value: a
    // server-auth credential does not have a "verification status of unverified", it has no
    // verification concept at all, and reporting one would invite a client to display it.
    providerConfig: family === "provider" ? row.providerConfig : null,
    isDefault: family === "provider" ? row.isDefault : null,
    verificationStatus: family === "provider" ? row.verificationStatus : null,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    verificationCheckedAt: row.verificationCheckedAt?.toISOString() ?? null,
    verificationFailureCode: row.verificationFailureCode,
    secretVersion: row.secretVersion,
    hasClientSecret: true as const,
    secretRotatedAt: row.secretRotatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The single plaintext secret a credential carries, whatever the dialog calls it.
 *
 * All three kinds store exactly one secret; only its label differs (Client Secret, Signing
 * Secret, Token). Collapsing them here keeps one encrypted slot rather than three columns
 * where two are always null.
 */
function secretOf(input: CreateCredentialInput): string {
  switch (input.kind) {
    case "oauth2": return input.clientSecret;
    case "hmac": return input.signingSecret;
    case "bearer": return input.token;
    case "api_key": return input.apiKey;
  }
}

/** The non-secret columns, which exist only for OAuth2. */
function oauthColumnsOf(input: CreateCredentialInput) {
  return input.kind === "oauth2"
    ? { tokenUrl: input.tokenUrl, clientId: input.clientId, scope: input.scope }
    : { tokenUrl: null, clientId: null, scope: null };
}

export type ResolvedOAuthCredential = {
  id: string;
  orgId: string;
  name: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

/** Runtime-only projection for generic customer-server authentication. */
export type ResolvedServerAuthCredential = {
  id: string;
  orgId: string;
  kind: "oauth2" | "hmac" | "bearer";
  secretVersion: number;
  encryptionEnabled: boolean;
  secret: string;
  tokenUrl: string | null;
  clientId: string | null;
  scope: string;
};

@Injectable()
export class CredentialService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(PROVIDER_CREDENTIAL_VERIFIER) private readonly verifier: ProviderCredentialVerifier,
  ) {}

  /**
   * Refuses to accept a provider credential this process cannot actually verify.
   *
   * Checked at the create/verify boundary rather than at boot, because the offline double is
   * legitimate in a deployment that has no provider credentials at all -- it is only a lie
   * once a customer is told their key was stored after being checked. The same fail-closed
   * shape `CallDispatchOrchestratorService` applies to `StubCallTransportProvider`.
   */
  private assertVerifierIsReal(): void {
    if (env().NODE_ENV === "production" && this.verifier instanceof OfflineProviderCredentialVerifier) {
      throw new ApiError(
        503,
        "CREDENTIAL_VERIFICATION_UNAVAILABLE",
        "Provider credential verification is not configured on this deployment.",
      );
    }
  }

  /**
   * The verification columns a probe outcome writes.
   *
   * `verification_checked_at` is stamped from the DATABASE clock for the same reason
   * `secret_rotated_at` is: creation writes timestamps from a column default, and a value
   * taken from the API process clock could land before the creation it follows whenever the
   * two disagree.
   */
  private verificationColumns(outcome: ProviderVerificationOutcome) {
    if (outcome.outcome === "valid") {
      return {
        verificationStatus: "verified" as const,
        verifiedAt: sql`now()`,
        verificationCheckedAt: sql`now()`,
        verificationFailureCode: null,
      };
    }
    if (outcome.outcome === "rejected") {
      return {
        verificationStatus: "failed" as const,
        verifiedAt: null,
        verificationCheckedAt: sql`now()`,
        verificationFailureCode: outcome.failureCode,
      };
    }
    // Inconclusive. Recorded as unverified WITH a reason, so "never checked" and "checked, but
    // the provider could not answer" stay distinguishable -- they call for different actions.
    return {
      verificationStatus: "unverified" as const,
      verifiedAt: null,
      verificationCheckedAt: sql`now()`,
      verificationFailureCode: outcome.failureCode,
    };
  }

  async list(orgId: string) {
    const rows = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .orderBy(desc(organizationCredentials.createdAt), desc(organizationCredentials.id));
    return rows.map(serialize);
  }

  async create(orgId: string, userId: string | undefined, input: CreateCredentialInput, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    const isProvider = input.kind === "api_key";
    const id = newId("credential");

    // Verification happens BEFORE anything is written, and before a transaction is opened.
    //
    // Before: a key the provider positively rejects must leave nothing behind, not a row that
    // is later marked bad. Outside a transaction: this is a network call to a third party, and
    // holding a row lock across one hands an unrelated outage the power to block writers here.
    let verification: ProviderVerificationOutcome | undefined;
    if (isProvider) {
      // A LiveKit project is refused here, before anything is written, when this deployment
      // runs no media worker for it. A worker connects outward to ONE server at startup, so a
      // room created in an unserved project is a room nothing ever joins -- a Call that rings
      // forever rather than failing. Refusing at save time costs the customer one error while
      // they are still configuring; accepting it would cost them their next Call.
      if (input.providerKey === "livekit") {
        const config = env();
        assertProjectIsServed(input.providerConfig.url ?? "", servedProjectUrls(config));
        // The region is a statement the customer makes about their project: a value no rule could
        // read is refused now, not silently treated as "unknown" when their Indian number is refused.
        const region = input.providerConfig.region;
        if (region !== undefined && region !== "" && parseMediaRegion(region) === null) {
          throw new ApiError(
            422,
            "LIVEKIT_MEDIA_REGION_INVALID",
            `The media region must be one of: ${MEDIA_REGIONS.join(", ")}.`,
          );
        }
      }
      this.assertVerifierIsReal();
      verification = await this.verifier.verify({
        providerKey: input.providerKey,
        secret: input.apiKey,
        config: input.providerConfig,
      });
      if (verification.outcome === "rejected") {
        throw new ApiError(
          422,
          "CREDENTIAL_REJECTED_BY_PROVIDER",
          "The provider rejected this credential, so it was not stored.",
          // The machine-readable code only. Never the provider's response body, which for an
          // authentication failure routinely echoes the key that was just sent to it.
          { providerKey: input.providerKey, failureCode: verification.failureCode },
        );
      }
    }

    const encrypted = this.encryption.encrypt(secretOf(input), credentialAad(orgId, id));
    const oauthColumns = oauthColumnsOf(input);

    try {
      await this.database.db.transaction(async (tx) => {
        if (isProvider && input.isDefault) {
          // Demote the incumbent inside the same transaction as the insert. The partial unique
          // index would otherwise reject the insert, and doing it in two transactions would
          // leave a window with no default at all for this provider.
          await tx.update(organizationCredentials)
            .set({ isDefault: false, updatedAt: sql`now()` })
            .where(and(
              eq(organizationCredentials.orgId, orgId),
              eq(organizationCredentials.family, "provider"),
              eq(organizationCredentials.providerKey, input.providerKey),
              eq(organizationCredentials.isDefault, true),
              isNull(organizationCredentials.deletedAt),
            ));
        }
        await tx.insert(organizationCredentials).values({
          id,
          orgId,
          createdByUserId: userId,
          name: input.name,
          normalizedName: normalizeCredentialName(input.name),
          // A provider credential authenticates Acalys to a THIRD PARTY; every other kind
          // authenticates Acalys to the CUSTOMER's server and is server_auth for the reserved
          // custom-http provider. The request shape makes these mutually exclusive: `api_key`
          // is the only provider kind and is not a valid server_auth kind.
          family: isProvider ? "provider" : "server_auth",
          providerKey: isProvider ? input.providerKey : CUSTOM_HTTP_PROVIDER,
          kind: input.kind,
          encryptionEnabled: isProvider ? false : input.encryptionEnabled,
          ...oauthColumns,
          ...(isProvider
            ? {
                providerConfig: input.providerConfig,
                isDefault: input.isDefault,
                ...this.verificationColumns(verification!),
              }
            : {}),
          clientSecretCiphertext: encrypted.ciphertext,
          clientSecretIv: encrypted.iv,
          clientSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
        });
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId,
          action: "credential.created",
          resourceType: "credential",
          resourceId: id,
          requestId,
          // Never the secret, and never a full URL: only the origin, which identifies the
          // endpoint without carrying anything a path or query might hide.
          metadata: {
            name: input.name,
            kind: input.kind,
            ...(input.kind === "oauth2"
              ? { tokenOrigin: new URL(input.tokenUrl).origin, hasScope: input.scope.length > 0 }
              : {}),
            ...(isProvider
              ? {
                  providerKey: input.providerKey,
                  isDefault: input.isDefault,
                  // The OUTCOME, never the key. That a credential was verified is the
                  // auditable fact; what was verified is not recordable.
                  verification: verification!.outcome,
                  ...(verification!.outcome === "inconclusive"
                    ? { verificationFailureCode: verification!.failureCode }
                    : {}),
                }
              : {}),
          },
        });
        await emitPlatformEvent(tx, {
          orgId,
          type: "credential.created",
          aggregateId: id,
          // Family and provider are non-secret identity. Without them a subscriber cannot tell
          // a provider key from a customer-server credential, which is the distinction the
          // whole family split exists to make legible.
          payload: {
            id,
            name: input.name,
            family: isProvider ? "provider" : "server_auth",
            providerKey: isProvider ? input.providerKey : CUSTOM_HTTP_PROVIDER,
          },
        });
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "organization_credentials_org_name_uidx")) {
        throw Errors.conflict("CREDENTIAL_NAME_EXISTS", "An active credential with this name already exists.");
      }
      throw error;
    }

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw new Error("Credential insert disappeared");
    return serialize(row);
  }

  /**
   * List credentials that can satisfy a capability.
   *
   * Filters on `family`, which is an indexed plain column, so eligibility is answered in SQL
   * without decrypting anything. The families are derived from the same policy the service
   * enforces on write, so a credential can never be offered here and then rejected on save.
   */
  async listWithCapability(orgId: string, capability: CredentialCapability) {
    const families = familiesWithCapability(capability);
    if (families.length === 0) return [];
    const providers = providersWithCapability(capability);
    // Family alone is not enough for a provider capability: every provider credential is in
    // the `provider` family, including ones granting a different capability entirely. Asking
    // for `provider_voice` and receiving an Anthropic key would be exactly the confusion the
    // capability model exists to prevent, so the provider set narrows it -- and both halves
    // come from the same policy, so the filter cannot disagree with the check.
    // A provider row qualifies only if its provider is one that carries the capability;
    // a non-provider row is already narrowed by `family` above and passes this clause.
    const providerNarrowing = providers.length > 0
      ? or(
          ne(organizationCredentials.family, "provider"),
          inArray(organizationCredentials.providerKey, [...providers]),
        )
      : ne(organizationCredentials.family, "provider");

    const rows = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
        inArray(organizationCredentials.family, [...families]),
        providerNarrowing,
      ))
      .orderBy(desc(organizationCredentials.createdAt), desc(organizationCredentials.id));
    return rows.map(serialize);
  }

  /**
   * Re-check a stored provider credential against its provider.
   *
   * The reason this endpoint has to exist: a credential stored while the provider was
   * unreachable is `unverified` forever otherwise, and a key revoked AT the provider would
   * keep reporting `verified` from the day it was created. Verification is a fact with a
   * timestamp, not a permanent property.
   *
   * Unlike creation, an authoritative rejection here does NOT delete anything -- the customer
   * may be about to fix it at the provider. The row is marked `failed` with its reason.
   */
  async verify(orgId: string, id: string, userId: string | undefined, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    this.assertVerifierIsReal();

    const [existing] = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1);
    if (!existing) throw Errors.notFound("credential");
    if (existing.family !== "provider") {
      throw new ApiError(
        409,
        "CREDENTIAL_NOT_VERIFIABLE",
        "Only provider credentials can be verified. A server-auth credential authenticates to the customer's own server, which Acalys must not probe uninvited.",
      );
    }

    // Decrypted here and never held beyond the probe. Not logged, not returned, not audited.
    const secret = this.decryptSecret(existing);
    const outcome = await this.verifier.verify({
      providerKey: existing.providerKey,
      secret,
      config: existing.providerConfig,
    });

    await this.database.db.transaction(async (tx) => {
      // Guarded on the secret version observed before the probe. A rotation that committed
      // while the probe was in flight tested a secret that is no longer stored, and writing
      // this result would attach the old key's verdict to the new key.
      const updated = await tx.update(organizationCredentials)
        .set({ ...this.verificationColumns(outcome), updatedAt: sql`now()` })
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          eq(organizationCredentials.secretVersion, existing.secretVersion),
          isNull(organizationCredentials.deletedAt),
        ))
        .returning({ id: organizationCredentials.id });
      if (updated.length === 0) {
        throw Errors.conflict(
          "CREDENTIAL_CHANGED_DURING_VERIFICATION",
          "The credential's secret changed while it was being verified. Verify it again.",
        );
      }
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.verified",
        resourceType: "credential",
        resourceId: id,
        requestId,
        metadata: {
          providerKey: existing.providerKey,
          secretVersion: existing.secretVersion,
          outcome: outcome.outcome,
          ...(outcome.outcome === "valid" ? {} : { failureCode: outcome.failureCode }),
        },
      });
    });

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    return serialize(row);
  }

  /**
   * Make this the credential used when nothing names one explicitly.
   *
   * Demotion and promotion happen in one transaction, so the partial unique index never sees
   * two defaults and no window exists in which the provider has none. Idempotent: setting the
   * incumbent again is a no-op that still returns the current state.
   */
  async setDefault(orgId: string, id: string, userId: string | undefined, requestId?: string) {
    if (!userId) throw Errors.unauthorized();
    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(organizationCredentials)
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          isNull(organizationCredentials.deletedAt),
        ))
        .limit(1).for("update");
      if (!existing) throw Errors.notFound("credential");
      if (existing.family !== "provider") {
        throw new ApiError(
          409,
          "CREDENTIAL_NOT_DEFAULTABLE",
          "Only provider credentials have a default. A server-auth credential is chosen by explicit reference, never implicitly.",
        );
      }
      if (existing.isDefault) return;

      await tx.update(organizationCredentials)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(and(
          eq(organizationCredentials.orgId, orgId),
          eq(organizationCredentials.family, "provider"),
          eq(organizationCredentials.providerKey, existing.providerKey),
          eq(organizationCredentials.isDefault, true),
          ne(organizationCredentials.id, id),
          isNull(organizationCredentials.deletedAt),
        ));
      await tx.update(organizationCredentials)
        .set({ isDefault: true, updatedAt: sql`now()` })
        .where(eq(organizationCredentials.id, id));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.default_set",
        resourceType: "credential",
        resourceId: id,
        requestId,
        metadata: { providerKey: existing.providerKey, name: existing.name },
      });
    });

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    return serialize(row);
  }

  /**
   * Decrypts a stored secret, translating the one operational failure worth distinguishing.
   *
   * An unloaded key version is a DEPLOYMENT problem -- a key retired too early, or a database
   * restored beside the wrong keyring -- not a corrupt row, and an operator sent looking for
   * damaged data will not find any. Every other failure is an authentication-tag failure,
   * which means the ciphertext or its binding was altered.
   */
  private decryptSecret(row: typeof organizationCredentials.$inferSelect): string {
    try {
      return this.encryption.decrypt({
        ciphertext: row.clientSecretCiphertext,
        iv: row.clientSecretIv,
        tag: row.clientSecretTag,
        keyVersion: row.keyVersion,
      }, credentialAad(row.orgId, row.id));
    } catch (error) {
      if (error instanceof UnknownKeyVersionError) {
        throw new ApiError(
          500,
          "CREDENTIAL_KEY_VERSION_UNSUPPORTED",
          "This deployment does not hold the encryption key this credential was written under.",
        );
      }
      throw new ApiError(500, "CREDENTIAL_DECRYPTION_FAILED", "Credential could not be decrypted.");
    }
  }

  /**
   * Replace a credential's secret material.
   *
   * Rotation replaces ONLY the secret. Name, kind and OAuth2 endpoint configuration are
   * metadata changes; folding them in would make "rotate" ambiguous about what it replaced.
   *
   * The row is locked FOR UPDATE so two concurrent rotations serialize rather than
   * interleaving into a state where the stored ciphertext, IV and tag come from different
   * encryptions -- which would be undecryptable rather than merely stale. The same lock makes
   * rotate-versus-delete deterministic: whichever commits first wins, and the loser observes
   * the committed outcome instead of writing over it.
   */
  async rotate(orgId: string, id: string, input: RotateCredentialInput, userId: string | undefined, requestId?: string) {
    if (!userId) throw Errors.unauthorized();

    // A provider rotation is verified BEFORE the row is locked, for the same two reasons
    // creation is: an authoritative rejection must not replace a working secret, and a
    // third-party network call must not be made while holding a row lock.
    //
    // The pre-read is unlocked and only supplies the provider identity, which is immutable --
    // 0031's family/provider CHECK and the identity trigger together mean it cannot change
    // under us. Whether the credential still EXISTS is decided by the locked read below.
    let verification: ProviderVerificationOutcome | undefined;
    const [preRead] = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1);
    if (preRead?.family === "provider") {
      this.assertVerifierIsReal();
      verification = await this.verifier.verify({
        providerKey: preRead.providerKey,
        secret: input.secret,
        config: preRead.providerConfig,
      });
      if (verification.outcome === "rejected") {
        throw new ApiError(
          422,
          "CREDENTIAL_REJECTED_BY_PROVIDER",
          "The provider rejected the replacement credential, so the existing one was left in place.",
          { providerKey: preRead.providerKey, failureCode: verification.failureCode },
        );
      }
    }

    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(organizationCredentials)
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          isNull(organizationCredentials.deletedAt),
        ))
        .limit(1).for("update");
      // Not-found rather than forbidden for another organization's id, so the response
      // cannot be used to probe which credential ids exist elsewhere.
      if (!existing) throw Errors.notFound("credential");

      // Re-checked under the lock. A credential that became a provider credential between the
      // pre-read and here is impossible today (family is immutable), but rotating one without
      // a verification result would silently store an unverified provider key.
      if (existing.family === "provider" && !verification) {
        throw Errors.conflict(
          "CREDENTIAL_CHANGED_DURING_ROTATION",
          "The credential changed while it was being rotated. Try again.",
        );
      }

      const encrypted = this.encryption.encrypt(input.secret, credentialAad(orgId, id));
      await tx.update(organizationCredentials).set({
        clientSecretCiphertext: encrypted.ciphertext,
        clientSecretIv: encrypted.iv,
        clientSecretTag: encrypted.tag,
        keyVersion: encrypted.keyVersion,
        // Advanced by exactly one, which the database also enforces both ways: it refuses a
        // version bump with no secret change, and a secret change with no version bump.
        secretVersion: existing.secretVersion + 1,
        // The new secret carries the NEW verdict. Leaving the old row's `verified` in place
        // would report the previous key's verification as though it applied to this one.
        ...(existing.family === "provider" ? this.verificationColumns(verification!) : {}),
        // The database clock, not the API process's. `secret_rotated_at` is written by a
        // column DEFAULT of now() at creation, so a rotation stamped from a second clock
        // could land BEFORE the creation it follows whenever the two disagree -- and the
        // column would then misreport the order of its own history.
        secretRotatedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
      ));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.rotated",
        resourceType: "credential",
        resourceId: id,
        requestId,
        // Neither the new secret nor the old one. That a rotation happened, to what kind of
        // credential, and which secret version it produced, is the auditable fact.
        metadata: {
          name: existing.name,
          kind: existing.kind,
          secretVersion: existing.secretVersion + 1,
          ...(existing.family === "provider"
            ? {
                providerKey: existing.providerKey,
                verification: verification!.outcome,
                ...(verification!.outcome === "inconclusive" ? { verificationFailureCode: verification!.failureCode } : {}),
              }
            : {}),
        },
      });
    });

    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, id), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    return serialize(row);
  }

  async remove(orgId: string, id: string, userId: string | undefined, requestId?: string): Promise<void> {
    if (!userId) throw Errors.unauthorized();
    const now = new Date();
    await this.database.db.transaction(async (tx) => {
      const [credential] = await tx.select({ id: organizationCredentials.id, name: organizationCredentials.name })
        .from(organizationCredentials)
        .where(and(
          eq(organizationCredentials.id, id),
          eq(organizationCredentials.orgId, orgId),
          isNull(organizationCredentials.deletedAt),
        ))
        .limit(1)
        .for("update");
      if (!credential) throw Errors.notFound("credential");

      const [inUse] = await tx.select({ id: tools.id }).from(tools)
        .where(and(eq(tools.orgId, orgId), eq(tools.credentialId, id), isNull(tools.deletedAt)))
        .limit(1);
      if (inUse) {
        throw Errors.conflict(
          "CREDENTIAL_IN_USE",
          "This credential is attached to an active published tool. Remove it from the tool before deleting the credential.",
          { toolId: inUse.id, usage: "published_tool" },
        );
      }

      const [draftUse] = await tx.select({ toolId: toolDrafts.toolId, userId: toolDrafts.userId }).from(toolDrafts)
        .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.credentialId, id)))
        .limit(1);
      if (draftUse) {
        throw Errors.conflict(
          "CREDENTIAL_IN_USE",
          "This credential is attached to an active tool draft. Remove it from every draft before deleting the credential.",
          { toolId: draftUse.toolId, usage: "tool_draft" },
        );
      }

      await tx.update(organizationCredentials)
        .set({ deletedAt: now, deletedByUserId: userId, updatedAt: now })
        .where(eq(organizationCredentials.id, id));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "user",
        actorId: userId,
        action: "credential.deleted",
        resourceType: "credential",
        resourceId: id,
        requestId,
        metadata: { name: credential.name },
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "credential.deleted",
        aggregateId: id,
        payload: { id },
      });
    });
  }

  /**
   * Server-side boundary for future tool/provider runtimes. Never expose this value from a
   * controller, log it, place it on the outbox, or serialize it into an audit event.
   */
  async resolveClientSecret(orgId: string, id: string): Promise<ResolvedOAuthCredential> {
    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    // OAuth2-shaped resolution for an HMAC or Bearer credential would have to invent a token
    // endpoint and client id. Failing closed keeps the execution boundary honest: a caller
    // asking for the wrong shape gets an error, not a half-populated credential.
    if (row.kind !== "oauth2" || row.tokenUrl === null || row.clientId === null) {
      throw new ApiError(500, "CREDENTIAL_KIND_MISMATCH", "Credential is not an OAuth2 client-credentials credential.");
    }

    // There was a `keyVersion !== 1` rejection here, recorded as an open release risk in
    // docs/BACKEND_INTEGRATION_STATUS_2026-09-06.md. It was wrong rather than merely strict:
    // `EncryptionKeyring.keyFor` already raises for a version this deployment does not hold and
    // never falls back to another key, so the guard added nothing except refusing a
    // legitimately rotated credential that this deployment CAN decrypt -- which is exactly the
    // state the encryption-rotation tooling produces. The operational condition is now
    // surfaced from the keyring, where it is actually known.
    const clientSecret = this.decryptSecret(row);
    return {
      id: row.id,
      orgId: row.orgId,
      name: row.name,
      tokenUrl: row.tokenUrl,
      clientId: row.clientId,
      clientSecret,
      scope: row.scope ?? "",
    };
  }

  /**
   * Resolve any credential that may authenticate an outbound request to the customer's server.
   *
   * This is deliberately runtime-only: callers receive plaintext only inside the backend
   * process, and controllers never expose this method. Deleted credentials disappear from the
   * result immediately, so revocation applies to the very next request; rotations advance the
   * returned version so token caches cannot keep using the superseded secret.
   */
  async resolveServerAuthCredential(orgId: string, id: string): Promise<ResolvedServerAuthCredential> {
    const [row] = await this.database.db.select().from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, id),
        eq(organizationCredentials.orgId, orgId),
        eq(organizationCredentials.family, "server_auth"),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1);
    if (!row) throw Errors.notFound("credential");
    if (row.kind !== "oauth2" && row.kind !== "hmac" && row.kind !== "bearer") {
      throw new ApiError(500, "CREDENTIAL_KIND_MISMATCH", "Credential cannot authenticate a customer server.");
    }
    if (row.kind === "oauth2" && (row.tokenUrl === null || row.clientId === null)) {
      throw new ApiError(500, "CREDENTIAL_CONFIGURATION_INVALID", "OAuth2 credential configuration is incomplete.");
    }
    return {
      id: row.id,
      orgId: row.orgId,
      kind: row.kind,
      secretVersion: row.secretVersion,
      encryptionEnabled: row.encryptionEnabled,
      secret: this.decryptSecret(row),
      tokenUrl: row.tokenUrl,
      clientId: row.clientId,
      scope: row.scope ?? "",
    };
  }
}
