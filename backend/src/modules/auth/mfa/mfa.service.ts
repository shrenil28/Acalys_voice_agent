import { Inject, Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { auditEvents, mfaChallenges, organizationMemberships, userMfaBackupCodes, userMfaFactors, users } from "../../../common/db/schema.js";
import { EncryptionService } from "../../../common/crypto/encryption.service.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import type { Principal } from "../../../common/http/request-context.js";
import { randomToken, sha256 } from "../../../common/security/hashing.js";
import { newId } from "../../../common/security/ids.js";
import { env } from "../../../config/env.js";
import { generateBackupCode, normalizeBackupCode } from "./backup-codes.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/** Five minutes: long enough to open an authenticator app, short enough that a stolen challenge is stale. */
const CHALLENGE_TTL_MS = 5 * 60 * 1_000;
/** A six-digit code has a million values; five tries per challenge keeps guessing hopeless. */
const CHALLENGE_MAX_ATTEMPTS = 5;
const BACKUP_CODE_COUNT = 10;

/** Additional authenticated data: a secret decrypts only as the user it was stored for. */
function secretAad(userId: string): string {
  return `mfa:totp:${userId}`;
}

/**
 * Every wrong answer looks the same.
 *
 * Distinguishing "no such challenge" from "wrong code" from "out of attempts" would tell someone which half
 * of a login they had right, and the next step is the same in every case: start again.
 */
function invalidCode(): ApiError {
  return new ApiError(422, "MFA_CODE_INVALID", "That code is not valid. Try again, or use a recovery code.");
}

export type MfaStatus = {
  enrolled: boolean;
  verifiedAt: string | null;
  backupCodesRemaining: number;
  organizationRequiresMfa: boolean;
};

/**
 * Production readiness R3, slice 5: the second factor.
 *
 * Owner decision: optional per person, and an organization may require it. Both are honoured here — a person
 * enrols for themselves, and an organization that requires it gates what an unenrolled member may do rather
 * than locking them out of the product they just signed into.
 */
@Injectable()
export class MfaService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(EncryptionService) private readonly encryption: EncryptionService,
  ) {}

  async status(principal: Principal): Promise<MfaStatus> {
    const userId = this.requireUser(principal);
    const [factor] = await this.database.db.select({ verifiedAt: userMfaFactors.verifiedAt })
      .from(userMfaFactors).where(eq(userMfaFactors.userId, userId)).limit(1);
    const unused = await this.database.db.select({ id: userMfaBackupCodes.id })
      .from(userMfaBackupCodes)
      .where(and(eq(userMfaBackupCodes.userId, userId), isNull(userMfaBackupCodes.usedAt)));
    const requires = await this.organizationRequiresMfa(principal.orgId);

    return {
      enrolled: Boolean(factor?.verifiedAt),
      verifiedAt: factor?.verifiedAt ? factor.verifiedAt.toISOString() : null,
      backupCodesRemaining: unused.length,
      organizationRequiresMfa: requires,
    };
  }

  /**
   * Starts enrolment and hands back the secret ONCE.
   *
   * The secret is shown here and never again: it is stored encrypted, and there is no route that returns it.
   * Someone who loses their phone recovers with a backup code, not by re-reading the secret.
   */
  async beginEnrollment(principal: Principal): Promise<{ secret: string; otpauthUri: string }> {
    const userId = this.requireUser(principal);
    // The label comes from the account, never from the request: a caller-supplied address would put someone
    // else's name on the entry in an authenticator app.
    const [account] = await this.database.db.select({ email: users.email })
      .from(users).where(eq(users.id, userId)).limit(1);
    if (!account) throw Errors.forbidden("A second factor applies to dashboard accounts.");
    const secret = generateTotpSecret();
    const encrypted = this.encryption.encrypt(secret, secretAad(userId));

    await this.database.db.transaction(async (tx) => {
      const [existing] = await tx.select({ verifiedAt: userMfaFactors.verifiedAt })
        .from(userMfaFactors).where(eq(userMfaFactors.userId, userId)).limit(1).for("update");
      // Re-enrolling while already enrolled would silently swap the factor an organization relies on. Remove
      // the current one deliberately first.
      if (existing?.verifiedAt) {
        throw Errors.conflict("MFA_ALREADY_ENROLLED", "A second factor is already set up. Remove it before setting up another.");
      }

      await tx.delete(userMfaFactors).where(eq(userMfaFactors.userId, userId));
      await tx.insert(userMfaFactors).values({
        id: newId("mfaFactor"),
        userId,
        type: "totp",
        secretCiphertext: encrypted.ciphertext,
        secretIv: encrypted.iv,
        secretTag: encrypted.tag,
        secretKeyVersion: encrypted.keyVersion,
      });
    });

    return { secret, otpauthUri: otpauthUri({ secret, account: account.email, issuer: "Acalys" }) };
  }

  /**
   * Finishes enrolment by proving the app holds the same secret, and issues recovery codes once.
   *
   * Without this step an account could be "protected" by a secret nobody ever scanned, and the next login
   * would lock its owner out.
   */
  async confirmEnrollment(principal: Principal, code: string, requestId?: string): Promise<{ backupCodes: string[] }> {
    const userId = this.requireUser(principal);

    return this.database.db.transaction(async (tx) => {
      const [factor] = await tx.select().from(userMfaFactors)
        .where(eq(userMfaFactors.userId, userId)).limit(1).for("update");
      if (!factor) throw Errors.conflict("MFA_NOT_STARTED", "Start setting up a second factor first.");
      if (factor.verifiedAt) throw Errors.conflict("MFA_ALREADY_ENROLLED", "A second factor is already set up.");

      const now = await databaseAuthorityNow(tx);
      const secret = this.decryptSecret(factor, userId);
      const result = verifyTotp({ secret, code, nowMs: now.getTime(), minStep: factor.lastUsedStep });
      if (!result.valid) throw invalidCode();

      await tx.update(userMfaFactors)
        .set({ verifiedAt: now, lastUsedStep: result.step, updatedAt: now })
        .where(eq(userMfaFactors.id, factor.id));

      // Fresh codes replace anything left from a previous factor.
      await tx.delete(userMfaBackupCodes).where(eq(userMfaBackupCodes.userId, userId));
      const codes = Array.from({ length: BACKUP_CODE_COUNT }, () => generateBackupCode());
      await tx.insert(userMfaBackupCodes).values(codes.map((backupCode) => ({
        id: newId("mfaBackupCode"),
        userId,
        codeHash: sha256(backupCode),
      })));

      await this.auditForUser(tx, userId, "auth.mfa.enrolled", requestId, { backupCodesIssued: codes.length });
      return { backupCodes: codes };
    });
  }

  /**
   * Removes the second factor, on proof that the person still holds it.
   *
   * A signed-in session is not enough: an unattended browser would otherwise be able to strip the protection
   * the account was given. A recovery code counts as proof, which is the path for a lost phone.
   */
  async disable(principal: Principal, code: string, requestId?: string): Promise<void> {
    const userId = this.requireUser(principal);

    await this.database.db.transaction(async (tx) => {
      const [factor] = await tx.select().from(userMfaFactors)
        .where(eq(userMfaFactors.userId, userId)).limit(1).for("update");
      if (!factor?.verifiedAt) throw Errors.conflict("MFA_NOT_ENROLLED", "No second factor is set up.");

      const now = await databaseAuthorityNow(tx);
      const accepted = await this.acceptCode(tx, { userId, factor, code, nowMs: now.getTime() });
      if (!accepted) throw invalidCode();

      await tx.delete(userMfaFactors).where(eq(userMfaFactors.userId, userId));
      await tx.delete(userMfaBackupCodes).where(eq(userMfaBackupCodes.userId, userId));
      await this.auditForUser(tx, userId, "auth.mfa.disabled", requestId, {});
    });
  }

  /** A password was accepted. If a factor exists, hand back a challenge instead of letting a session exist. */
  async challengeIfEnrolled(userId: string): Promise<{ token: string; expiresAt: Date } | null> {
    const [factor] = await this.database.db.select({ verifiedAt: userMfaFactors.verifiedAt })
      .from(userMfaFactors).where(eq(userMfaFactors.userId, userId)).limit(1);
    if (!factor?.verifiedAt) return null;

    const token = randomToken(32);
    const now = await databaseAuthorityNow(this.database.db);
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    await this.database.db.insert(mfaChallenges).values({
      id: newId("mfaChallenge"),
      userId,
      tokenHash: sha256(token),
      expiresAt,
    });
    return { token, expiresAt };
  }

  /**
   * Spends a challenge with a code.
   *
   * Attempts are counted on the challenge itself, so guessing costs a fresh password login every five tries
   * rather than being unlimited against one token.
   */
  async consumeChallenge(challengeToken: string, code: string): Promise<{ userId: string }> {
    const tokenHash = sha256(challengeToken);

    const outcome = await this.database.db.transaction(async (tx): Promise<{ userId: string } | { failedChallengeId: string }> => {
      const [challenge] = await tx.select().from(mfaChallenges)
        .where(eq(mfaChallenges.tokenHash, tokenHash)).limit(1).for("update");
      if (!challenge || challenge.consumedAt) throw invalidCode();

      const now = await databaseAuthorityNow(tx);
      if (challenge.expiresAt.getTime() <= now.getTime()) throw invalidCode();
      if (challenge.attempts >= CHALLENGE_MAX_ATTEMPTS) throw invalidCode();

      const [factor] = await tx.select().from(userMfaFactors)
        .where(eq(userMfaFactors.userId, challenge.userId)).limit(1).for("update");
      if (!factor?.verifiedAt) throw invalidCode();

      const accepted = await this.acceptCode(tx, { userId: challenge.userId, factor, code, nowMs: now.getTime() });
      if (!accepted) {
        // Reported, not thrown: throwing here would roll back the transaction, and the attempt counter with
        // it, leaving guessing unbounded. The count is written outside, where nothing can undo it.
        return { failedChallengeId: challenge.id };
      }

      const spent = await tx.update(mfaChallenges)
        .set({ consumedAt: now })
        .where(and(eq(mfaChallenges.id, challenge.id), isNull(mfaChallenges.consumedAt)))
        .returning({ id: mfaChallenges.id });
      if (spent.length === 0) throw invalidCode();

      return { userId: challenge.userId };
    });

    if ("failedChallengeId" in outcome) {
      // Its own statement, so the count survives the wrong answer. This is the only thing that makes
      // guessing a six-digit code cost anything.
      await this.database.db.update(mfaChallenges)
        .set({ attempts: sql`${mfaChallenges.attempts} + 1` })
        .where(eq(mfaChallenges.id, outcome.failedChallengeId));
      throw invalidCode();
    }
    return outcome;
  }

  async organizationRequiresMfa(orgId: string): Promise<boolean> {
    const [row] = await this.database.db.select({ requireMfa: sql<boolean>`require_mfa` })
      .from(sql`organizations`).where(sql`id = ${orgId}`).limit(1);
    return Boolean(row?.requireMfa);
  }

  /**
   * Accepts a time code or a recovery code, and spends whichever it was.
   *
   * A time code records the step it belonged to, so the same six digits cannot be replayed within their
   * window. A recovery code is marked used, so it works exactly once.
   */
  private async acceptCode(
    tx: Transaction,
    input: { userId: string; factor: typeof userMfaFactors.$inferSelect; code: string; nowMs: number },
  ): Promise<boolean> {
    const secret = this.decryptSecret(input.factor, input.userId);
    const result = verifyTotp({ secret, code: input.code, nowMs: input.nowMs, minStep: input.factor.lastUsedStep });
    if (result.valid) {
      await tx.update(userMfaFactors)
        .set({ lastUsedStep: result.step, updatedAt: sql`clock_timestamp()` })
        .where(eq(userMfaFactors.id, input.factor.id));
      return true;
    }

    const normalized = normalizeBackupCode(input.code);
    const spent = await tx.update(userMfaBackupCodes)
      .set({ usedAt: sql`clock_timestamp()` })
      .where(and(
        eq(userMfaBackupCodes.userId, input.userId),
        eq(userMfaBackupCodes.codeHash, sha256(normalized)),
        isNull(userMfaBackupCodes.usedAt),
      ))
      .returning({ id: userMfaBackupCodes.id });
    return spent.length > 0;
  }

  private decryptSecret(factor: typeof userMfaFactors.$inferSelect, userId: string): string {
    return this.encryption.decrypt({
      ciphertext: factor.secretCiphertext,
      iv: factor.secretIv,
      tag: factor.secretTag,
      keyVersion: factor.secretKeyVersion,
    }, secretAad(userId));
  }

  private async auditForUser(tx: Transaction, userId: string, action: string, requestId: string | undefined, metadata: Record<string, unknown>): Promise<void> {
    const memberships = await tx.select({ orgId: organizationMemberships.orgId })
      .from(organizationMemberships).where(eq(organizationMemberships.userId, userId));
    if (memberships.length === 0) return;
    await tx.insert(auditEvents).values(memberships.map((membership) => ({
      id: newId("audit"),
      orgId: membership.orgId,
      actorType: "user" as const,
      actorId: userId,
      action,
      resourceType: "user",
      resourceId: userId,
      requestId,
      metadata,
    })));
  }

  private requireUser(principal: Principal): string {
    if (principal.authType !== "session" || !principal.userId) {
      throw Errors.forbidden("A second factor applies to dashboard accounts.");
    }
    return principal.userId;
  }
}
