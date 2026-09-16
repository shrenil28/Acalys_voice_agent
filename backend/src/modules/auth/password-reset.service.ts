import { Inject, Injectable, Logger } from "@nestjs/common";
import argon2 from "argon2";
import { and, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, organizationMemberships, passwordResetTokens, sessions, users } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { normalizeEmail, randomToken, sha256 } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TransactionalEmailService } from "../email/transactional-email.service.js";
import { PASSWORD_OPTIONS } from "./auth.service.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/** One hour. A verification link only proves an address; this one opens the account. */
const TOKEN_TTL_MS = 60 * 60 * 1_000;

/**
 * Unknown, expired, already used and address-changed links answer identically.
 *
 * Anything else would let someone learn whether a link ever existed, and the customer's next step is the
 * same in every case: ask for a new one.
 */
function invalidToken(): ApiError {
  return new ApiError(422, "PASSWORD_RESET_TOKEN_INVALID", "That reset link is invalid or has expired. Request a new one.");
}

/**
 * Production readiness R3, slice 3: getting back into an account, and changing a password from inside one.
 *
 * The raw token exists only in the message; the database keeps its digest. Completing a reset revokes every
 * session, because the whole point of a reset is that someone may have been using the account.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(TransactionalEmailService) private readonly emails: TransactionalEmailService,
  ) {}

  /**
   * Sends a reset link, and says nothing about whether the address is registered.
   *
   * The caller always sees the same answer. An unknown address does the same amount of work as a known one
   * up to the point where there is nothing to send.
   */
  async request(email: string, meta: { requestId?: string } = {}): Promise<void> {
    const emailNormalized = normalizeEmail(email);
    const [user] = await this.database.db.select({
      id: users.id,
      email: users.email,
      disabledAt: users.disabledAt,
    }).from(users).where(eq(users.emailNormalized, emailNormalized)).limit(1);

    // A disabled account is not reset back into existence by mail.
    if (!user || user.disabledAt) {
      this.logger.log({ event: "password_reset_requested_for_unknown_account", component: "password_reset" });
      return;
    }

    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      // One live link per mailbox: asking again stops the previous link working, so two people holding two
      // messages cannot both open the account.
      await tx.update(passwordResetTokens)
        .set({ expiresAt: sql`clock_timestamp()` })
        .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.consumedAt)));

      const rawToken = randomToken(32);
      const tokenId = newId("passwordResetToken");
      const link = `${env().DASHBOARD_ORIGIN}/reset-password?token=${encodeURIComponent(rawToken)}`;

      const queued = await this.emails.enqueue({
        kind: "password.reset",
        to: user.email,
        subject: "Reset your Acalys password",
        text: [
          "Someone asked to reset the password for this Acalys account.",
          "",
          link,
          "",
          "This link works once and expires in one hour.",
          "If this was not you, you can ignore this message: nothing changes until the link is used.",
        ].join("\n"),
        userId: user.id,
        idempotencyKey: tokenId,
      }, tx);

      await tx.insert(passwordResetTokens).values({
        id: tokenId,
        userId: user.id,
        emailNormalized,
        tokenHash: sha256(rawToken),
        expiresAt: new Date(now.getTime() + TOKEN_TTL_MS),
        transactionalEmailId: queued.id,
      });
    });
  }

  /**
   * Spends a link and replaces the password.
   *
   * Hashing happens before the transaction: Argon2id is deliberately slow, and holding a database
   * transaction open across it would keep a row locked for no reason. The token is re-checked and consumed
   * INSIDE the transaction, so two clicks cannot both reset.
   */
  async confirm(input: { token: string; password: string }, meta: { requestId?: string } = {}): Promise<{ userId: string }> {
    const tokenHash = sha256(input.token);
    const [candidate] = await this.database.db.select({ id: passwordResetTokens.id })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.tokenHash, tokenHash))
      .limit(1);
    // Refuse an unusable link before spending CPU on hashing: otherwise this route is a free Argon2 machine.
    if (!candidate) throw invalidToken();

    const passwordHash = (await argon2.hash(input.password, PASSWORD_OPTIONS)) as unknown as string;

    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select({
        id: passwordResetTokens.id,
        userId: passwordResetTokens.userId,
        emailNormalized: passwordResetTokens.emailNormalized,
        expiresAt: passwordResetTokens.expiresAt,
        consumedAt: passwordResetTokens.consumedAt,
        currentEmail: users.emailNormalized,
        disabledAt: users.disabledAt,
        verifiedAt: users.emailVerifiedAt,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
        .from(passwordResetTokens)
        .innerJoin(users, eq(users.id, passwordResetTokens.userId))
        .where(eq(passwordResetTokens.tokenHash, tokenHash))
        .limit(1);

      if (!row || row.consumedAt || row.disabledAt) throw invalidToken();
      // The address moved after the link was sent: the old mailbox no longer speaks for this account.
      if (row.currentEmail !== row.emailNormalized) throw invalidToken();
      if (new Date(row.expiresAt).getTime() <= new Date(row.authorityNow).getTime()) throw invalidToken();

      const spent = await tx.update(passwordResetTokens)
        .set({ consumedAt: sql`clock_timestamp()` })
        .where(and(eq(passwordResetTokens.id, row.id), isNull(passwordResetTokens.consumedAt)))
        .returning({ id: passwordResetTokens.id });
      if (spent.length === 0) throw invalidToken();

      await tx.update(users)
        .set({
          passwordHash,
          // Using an emailed link proves control of the mailbox, which is exactly what verification proves.
          // An account that resets its password is therefore verified, rather than left unable to act.
          emailVerifiedAt: row.verifiedAt ?? sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(users.id, row.userId));

      await this.revokeSessions(tx, {
        userId: row.userId,
        reason: "password_reset",
        action: "auth.password.reset_completed",
        requestId: meta.requestId,
      });

      return { userId: row.userId };
    });
  }

  /**
   * Replaces the password for someone already signed in.
   *
   * The current password is required, and every OTHER session is revoked: if the account was shared or
   * stolen, changing the password is how the owner takes it back.
   */
  async change(principal: Principal, input: { currentPassword: string; newPassword: string }, meta: { requestId?: string } = {}): Promise<void> {
    const userId = principal.userId;
    if (principal.authType !== "session" || !userId) {
      throw new ApiError(403, "FORBIDDEN", "Changing a password applies to dashboard accounts.");
    }

    const [row] = await this.database.db.select({ passwordHash: users.passwordHash, disabledAt: users.disabledAt })
      .from(users).where(eq(users.id, userId)).limit(1);
    if (!row || row.disabledAt) throw new ApiError(401, "UNAUTHENTICATED", "Your session is invalid or has expired.");

    const valid = await argon2.verify(row.passwordHash, input.currentPassword);
    if (!valid) throw new ApiError(422, "CURRENT_PASSWORD_INCORRECT", "That is not your current password.");

    const passwordHash = (await argon2.hash(input.newPassword, PASSWORD_OPTIONS)) as unknown as string;

    await this.database.db.transaction(async (tx) => {
      await tx.update(users)
        .set({ passwordHash, updatedAt: sql`clock_timestamp()` })
        .where(eq(users.id, userId));
      await this.revokeSessions(tx, {
        userId,
        reason: "password_change",
        action: "auth.password.changed",
        requestId: meta.requestId,
        exceptSessionId: principal.sessionId,
      });
    });
  }

  /**
   * Revokes sessions and records why, one audit row per organization the person belongs to.
   *
   * Auditing per membership rather than per revoked session means a reset is still recorded when there was
   * nothing signed in -- which is exactly the case an operator would ask about later.
   */
  private async revokeSessions(
    tx: Transaction,
    input: { userId: string; reason: "password_reset" | "password_change"; action: string; requestId?: string; exceptSessionId?: string },
  ): Promise<number> {
    const now = await databaseAuthorityNow(tx);
    const conditions = [eq(sessions.userId, input.userId), eq(sessions.state, "active")];
    if (input.exceptSessionId) conditions.push(sql`${sessions.id} <> ${input.exceptSessionId}`);

    const revoked = await tx.update(sessions)
      .set({ state: "revoked", revokedAt: now, revokedReason: input.reason, updatedAt: now })
      .where(and(...conditions))
      .returning({ id: sessions.id });

    const memberships = await tx.select({ orgId: organizationMemberships.orgId })
      .from(organizationMemberships)
      .where(eq(organizationMemberships.userId, input.userId));

    if (memberships.length > 0) {
      await tx.insert(auditEvents).values(memberships.map((membership) => ({
        id: newId("audit"),
        orgId: membership.orgId,
        actorType: "user" as const,
        actorId: input.userId,
        action: input.action,
        resourceType: "user",
        resourceId: input.userId,
        requestId: input.requestId,
        metadata: { revokedSessionCount: revoked.length, reason: input.reason },
      })));
    }
    return revoked.length;
  }
}
