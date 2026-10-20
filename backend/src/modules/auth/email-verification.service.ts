import { Inject, Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { emailVerificationTokens, users } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { randomToken, sha256 } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TransactionalEmailService } from "../email/transactional-email.service.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

const TOKEN_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Every failure answers the same way.
 *
 * "Expired", "already used" and "no such token" are one response on purpose: a distinguishable answer turns
 * this route into an oracle for whether a token ever existed. The customer's next step is identical in all
 * three cases -- ask for another link -- so nothing is lost by saying so once.
 */
function invalidToken(): ApiError {
  return new ApiError(422, "EMAIL_VERIFICATION_TOKEN_INVALID", "That verification link is invalid or has expired. Request a new one.");
}

/** Keep the local convenience route indistinguishable from a route that does not exist outside development. */
export function assertDevelopmentEmailVerificationEnabled(nodeEnv: string): void {
  if (nodeEnv !== "development") {
    throw new ApiError(404, "NOT_FOUND", "Route not found.");
  }
}

export type IssuedVerification = { tokenId: string; outboxId: string };

/**
 * Production readiness R3, slice 2: proving an address belongs to the person who signed up.
 *
 * The raw token exists only in the message. The database keeps its SHA-256 digest, so a copy of the database
 * cannot verify anyone's address -- the same rule sessions already follow.
 */
@Injectable()
export class EmailVerificationService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(TransactionalEmailService) private readonly emails: TransactionalEmailService,
  ) {}

  /**
   * Issues a link and queues the message THROUGH THE CALLER'S TRANSACTION.
   *
   * Signup passes its own transaction, so a signup that rolls back leaves no token and sends no mail, and a
   * signup that commits cannot lose its verification message (slice 1).
   */
  async issue(input: { userId: string; email: string; emailNormalized: string; orgId?: string | null }, tx?: Transaction): Promise<IssuedVerification> {
    const db = tx ?? this.database.db;
    const now = await databaseAuthorityNow(db);
    const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS);

    // At most one live link per mailbox: the previous one stops working the moment a new one is issued, so a
    // resend cannot leave two usable links in two inboxes.
    await db.update(emailVerificationTokens)
      .set({ expiresAt: sql`clock_timestamp()` })
      .where(and(eq(emailVerificationTokens.userId, input.userId), isNull(emailVerificationTokens.consumedAt)));

    const rawToken = randomToken(32);
    const tokenId = newId("emailVerificationToken");
    const link = `${env().DASHBOARD_ORIGIN}/verify-email?token=${encodeURIComponent(rawToken)}`;

    const queued = await this.emails.enqueue({
      kind: "email.verification",
      to: input.email,
      subject: "Verify your email address",
      text: [
        "Confirm this address to finish setting up your Acalys account.",
        "",
        link,
        "",
        "This link works once and expires in 24 hours.",
        "If you did not create an account, you can ignore this message.",
      ].join("\n"),
      orgId: input.orgId ?? null,
      userId: input.userId,
      // Unique per issued token: a retried request reuses its row, while a genuine resend is a new message.
      idempotencyKey: tokenId,
    }, tx);

    await db.insert(emailVerificationTokens).values({
      id: tokenId,
      userId: input.userId,
      emailNormalized: input.emailNormalized,
      tokenHash: sha256(rawToken),
      expiresAt,
      transactionalEmailId: queued.id,
    });

    return { tokenId, outboxId: queued.id };
  }

  /**
   * Sends another link to the address on the account.
   *
   * An account that is already verified is answered exactly like one that is not, and no message is queued:
   * on a route anyone signed in can call, whether an address is verified is not worth confirming.
   */
  async resend(principal: Principal): Promise<{ alreadyVerified: boolean }> {
    if (principal.authType !== "session" || !principal.userId) {
      throw new ApiError(403, "FORBIDDEN", "Email verification applies to dashboard accounts.");
    }

    const [row] = await this.database.db.select({
      email: users.email,
      emailNormalized: users.emailNormalized,
      verifiedAt: users.emailVerifiedAt,
    }).from(users).where(eq(users.id, principal.userId)).limit(1);

    if (!row) throw new ApiError(403, "FORBIDDEN", "Email verification applies to dashboard accounts.");
    if (row.verifiedAt) return { alreadyVerified: true };

    await this.issue({
      userId: principal.userId,
      email: row.email,
      emailNormalized: row.emailNormalized,
      orgId: principal.orgId,
    });
    return { alreadyVerified: false };
  }

  /**
   * Local-development shortcut for exercising the full post-verification application flow.
   *
   * This is enforced on the server, not merely hidden by the frontend: a production or test process answers
   * exactly like an unknown route. It accepts only the current session's user and never an arbitrary id.
   */
  async verifyForDevelopment(principal: Principal): Promise<{ alreadyVerified: boolean }> {
    assertDevelopmentEmailVerificationEnabled(env().NODE_ENV);
    if (principal.authType !== "session" || !principal.userId) {
      throw new ApiError(403, "FORBIDDEN", "Email verification applies to dashboard accounts.");
    }

    const [row] = await this.database.db.select({ verifiedAt: users.emailVerifiedAt })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1);
    if (!row) throw new ApiError(403, "FORBIDDEN", "Email verification applies to dashboard accounts.");
    if (row.verifiedAt) return { alreadyVerified: true };

    await this.database.db.update(users)
      .set({ emailVerifiedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
      .where(eq(users.id, principal.userId));
    return { alreadyVerified: false };
  }

  /**
   * Spends a token and marks the address verified.
   *
   * Consumption and verification happen in one transaction, and the update that spends the token requires it
   * to still be unconsumed, so two simultaneous clicks verify once and the second is refused.
   */
  async verify(rawToken: string): Promise<{ userId: string; alreadyVerified: boolean }> {
    const tokenHash = sha256(rawToken);

    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select({
        id: emailVerificationTokens.id,
        userId: emailVerificationTokens.userId,
        emailNormalized: emailVerificationTokens.emailNormalized,
        expiresAt: emailVerificationTokens.expiresAt,
        consumedAt: emailVerificationTokens.consumedAt,
        currentEmail: users.emailNormalized,
        verifiedAt: users.emailVerifiedAt,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
        .from(emailVerificationTokens)
        .innerJoin(users, eq(users.id, emailVerificationTokens.userId))
        .where(eq(emailVerificationTokens.tokenHash, tokenHash))
        .limit(1);

      if (!row) throw invalidToken();
      if (row.consumedAt) throw invalidToken();
      // The address may have changed since the link was sent; a token proves the address it was issued for.
      if (row.currentEmail !== row.emailNormalized) throw invalidToken();
      if (new Date(row.expiresAt).getTime() <= new Date(row.authorityNow).getTime()) throw invalidToken();

      const spent = await tx.update(emailVerificationTokens)
        .set({ consumedAt: sql`clock_timestamp()` })
        .where(and(eq(emailVerificationTokens.id, row.id), isNull(emailVerificationTokens.consumedAt)))
        .returning({ id: emailVerificationTokens.id });
      // Another click won the race and spent it first.
      if (spent.length === 0) throw invalidToken();

      if (row.verifiedAt) return { userId: row.userId, alreadyVerified: true };

      await tx.update(users)
        .set({ emailVerifiedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(eq(users.id, row.userId));
      return { userId: row.userId, alreadyVerified: false };
    });
  }
}
