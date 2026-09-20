import { Inject, Injectable } from "@nestjs/common";
import argon2 from "argon2";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { coerceDatabaseDate, databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  auditEvents,
  organizationMemberships,
  organizations,
  sessions,
  userMfaFactors,
  users,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { OrgRole, Principal } from "../../common/http/request-context.js";
import { permissionsForRole } from "../../common/security/permissions.js";
import { hashIp, normalizeEmail, randomToken, sha256 } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import type { LoginInput, SignupInput, SwitchOrganizationInput } from "./auth.schemas.js";
import { EmailVerificationService } from "./email-verification.service.js";
import { MfaService } from "./mfa/mfa.service.js";
import { LoginAttemptLimiter } from "./login-attempt-limiter.service.js";

/** Shared with the password reset service, so one set of hashing parameters governs every password. */
export const PASSWORD_OPTIONS: any = {
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
};

const DUMMY_PASSWORD_HASH = argon2.hash("acalys-login-enumeration-resistance", PASSWORD_OPTIONS) as unknown as Promise<string>;

type SessionRevocationReason =
  | "logout"
  | "logout_all"
  | "user_session_management"
  | "organization_switch"
  | "active_session_limit"
  | "idle_expired"
  | "absolute_expired";

type RequestMeta = {
  ip?: string;
  userAgent?: string;
  requestId?: string;
};

type OrganizationSummary = {
  id: string;
  name: string;
  slug: string;
  role: OrgRole;
};

type SessionSummary = {
  id: string;
  organization: { id: string; name: string; slug: string };
  role: OrgRole;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  idleExpiresAt: string;
  current: boolean;
};

export type SessionContext = {
  /**
   * `emailVerified` is part of the session the dashboard reads (production readiness R3 slice 2). The gate is
   * enforced server-side, but a customer should see "confirm your email" before they try something and are
   * refused, so the state travels with the session rather than being inferred from a 403.
   */
  user: { id: string; email: string; firstName: string; lastName: string; emailVerified: boolean };
  organization: { id: string; name: string; slug: string };
  role: OrgRole;
  permissions: readonly string[];
  organizations: OrganizationSummary[];
  session: {
    id: string;
    expiresAt: string;
    idleExpiresAt: string;
  };
};

/** A login that stopped at the second factor: no session exists yet, and no cookie is set. */
export type MfaChallengeIssued = {
  mfaRequired: true;
  challengeToken: string;
  expiresAt: Date;
};

export type AuthResult = SessionContext & {
  sessionToken: string;
  expiresAt: Date;
  principal: Principal;
};

function slugify(value: string, organizationId: string): string {
  const base = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42) || "organization";
  return `${base}-${organizationId.replace(/^org_/, "")}`;
}

function idleExpiry(lastSeenAt: Date, absoluteExpiresAt: Date): Date {
  const idle = new Date(lastSeenAt.getTime() + env().SESSION_IDLE_TTL_SECONDS * 1_000);
  return idle < absoluteExpiresAt ? idle : absoluteExpiresAt;
}

function expiryReason(lastSeenAt: Date, absoluteExpiresAt: Date, now: Date): "idle_expired" | "absolute_expired" | null {
  if (absoluteExpiresAt <= now) return "absolute_expired";
  if (idleExpiry(lastSeenAt, absoluteExpiresAt) <= now) return "idle_expired";
  return null;
}

function sessionIsExpired(lastSeenAt: Date, absoluteExpiresAt: Date, now: Date): boolean {
  return expiryReason(lastSeenAt, absoluteExpiresAt, now) !== null;
}

function sanitizeUserAgent(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1024);
  return normalized || null;
}

/** What issuing a session needs to know about the person it is for. */
type AuthenticatedUserRow = {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string;
  emailVerifiedAt: Date | null;
};

function principalFor(
  sessionId: string,
  userId: string,
  orgId: string,
  role: OrgRole,
  emailVerified: boolean,
  mfaEnrollmentRequired = false,
): Principal {
  return {
    authType: "session",
    actorId: userId,
    userId,
    sessionId,
    orgId,
    role,
    scopes: [],
    // Stated explicitly at every construction site (production readiness R3 slice 2): defaulting it would
    // make "unknown" read as "verified", which is the direction that fails open.
    emailVerified,
    // Resolved per request from the live organization setting, so turning the requirement on takes effect
    // for sessions that already exist rather than only for new ones.
    mfaEnrollmentRequired,
  };
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(LoginAttemptLimiter) private readonly loginAttempts: LoginAttemptLimiter,
    @Inject(EmailVerificationService) private readonly verification: EmailVerificationService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  async signup(input: SignupInput, meta: RequestMeta): Promise<AuthResult> {
    const emailNormalized = normalizeEmail(input.email);
    const passwordHash = (await argon2.hash(input.password, PASSWORD_OPTIONS)) as unknown as string;
    const userId = newId("user");
    const orgId = newId("organization");
    const sessionId = newId("session");
    const sessionToken = randomToken(32);
    const tokenHash = sha256(sessionToken);
    const now = await databaseAuthorityNow(this.database.db);
    const expiresAt = new Date(now.getTime() + env().SESSION_TTL_SECONDS * 1_000);
    const slug = slugify(input.organizationName, orgId);

    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(users).values({
          id: userId,
          email: input.email.trim(),
          emailNormalized,
          passwordHash,
          firstName: input.firstName,
          lastName: input.lastName,
        });
        await tx.insert(organizations).values({ id: orgId, name: input.organizationName, slug });
        await tx.insert(organizationMemberships).values({ orgId, userId, role: "owner" });
        await tx.insert(sessions).values({
          id: sessionId,
          tokenHash,
          userId,
          orgId,
          ipHash: hashIp(meta.ip),
          userAgent: sanitizeUserAgent(meta.userAgent),
          expiresAt,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(auditEvents).values([
          {
            id: newId("audit"),
            orgId,
            actorType: "user",
            actorId: userId,
            action: "organization.created",
            resourceType: "organization",
            resourceId: orgId,
            requestId: meta.requestId,
            metadata: { signup: true },
          },
          {
            id: newId("audit"),
            orgId,
            actorType: "user",
            actorId: userId,
            action: "auth.session.created",
            resourceType: "session",
            resourceId: sessionId,
            requestId: meta.requestId,
            metadata: { reason: "signup" },
          },
        ]);

        // The verification message is queued in THIS transaction (production readiness R3 slice 2). A signup
        // that rolls back leaves no token and mails nobody; a signup that commits cannot lose its link. The
        // outbox delivers it afterwards, so an unreachable mail server never fails or delays a signup.
        await this.verification.issue({ userId, email: input.email.trim(), emailNormalized, orgId }, tx);
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "users_email_normalized_uidx")) {
        throw Errors.conflict("EMAIL_ALREADY_EXISTS", "An account with this email already exists.");
      }
      throw error;
    }

    // A new account has proved nothing yet: it signs in, and acts on nothing until the link is clicked.
    const principal = principalFor(sessionId, userId, orgId, "owner", false);
    return {
      sessionToken,
      expiresAt,
      principal,
      user: { id: userId, email: input.email.trim(), firstName: input.firstName, lastName: input.lastName, emailVerified: false },
      organization: { id: orgId, name: input.organizationName, slug },
      role: "owner",
      permissions: permissionsForRole("owner"),
      organizations: [{ id: orgId, name: input.organizationName, slug, role: "owner" }],
      session: { id: sessionId, expiresAt: expiresAt.toISOString(), idleExpiresAt: idleExpiry(now, expiresAt).toISOString() },
    };
  }

  async login(input: LoginInput, meta: RequestMeta): Promise<AuthResult | MfaChallengeIssued> {
    const emailNormalized = normalizeEmail(input.email);
    const loginBudget = await this.loginAttempts.consume(emailNormalized);
    const [row] = await this.database.db
      .select({
        userId: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        passwordHash: users.passwordHash,
        disabledAt: users.disabledAt,
        // Production readiness R3 slice 2: the principal states verification explicitly, so it is read here
        // rather than assumed by whoever constructs it.
        emailVerifiedAt: users.emailVerifiedAt,
      })
      .from(users)
      .where(eq(users.emailNormalized, emailNormalized))
      .limit(1);

    if (!row) {
      const dummyHash = await DUMMY_PASSWORD_HASH;
      await argon2.verify(dummyHash, input.password);
      if (loginBudget.limited) this.loginAttempts.throwLimited(loginBudget.retryAfterSeconds);
      throw new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }

    const valid = await argon2.verify(row.passwordHash, input.password);
    if (!valid || row.disabledAt) {
      if (loginBudget.limited) this.loginAttempts.throwLimited(loginBudget.retryAfterSeconds);
      throw new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }

    const replacementPasswordHash = argon2.needsRehash(row.passwordHash, PASSWORD_OPTIONS)
      ? (await argon2.hash(input.password, PASSWORD_OPTIONS)) as unknown as string
      : undefined;

    // Production readiness R3 slice 5: a password alone is not a session when a second factor exists. The
    // caller receives a challenge, and a session exists only once a code is verified — so there is never a
    // half-authenticated session to leak.
    const challenge = await this.mfa.challengeIfEnrolled(row.userId);
    if (challenge) {
      // The password was right, so the attempt budget is cleared: the second factor has its own, counted
      // per challenge, and one should not exhaust the other.
      await this.loginAttempts.clear(emailNormalized);
      return { mfaRequired: true, challengeToken: challenge.token, expiresAt: challenge.expiresAt };
    }

    return this.issueSessionForAuthenticatedUser(row, meta, emailNormalized, replacementPasswordHash);
  }

  /**
   * Issues a session for someone whose identity is already established.
   *
   * Extracted so the two ways in — a password alone, and a password followed by a second factor — issue
   * sessions through the SAME path. A second copy is where the active-session limit, the audit rows or the
   * organization resolution would quietly diverge.
   */
  private async issueSessionForAuthenticatedUser(
    row: AuthenticatedUserRow,
    meta: RequestMeta,
    emailNormalized: string,
    replacementPasswordHash?: string,
  ): Promise<AuthResult> {
    const sessionId = newId("session");
    const sessionToken = randomToken(32);
    const now = await databaseAuthorityNow(this.database.db);
    const expiresAt = new Date(now.getTime() + env().SESSION_TTL_SECONDS * 1_000);

    let committed: {
      membership: { orgId: string; role: OrgRole; orgName: string; orgSlug: string };
      organizations: OrganizationSummary[];
    };

    try {
      committed = await this.database.db.transaction(async (tx) => {
        const [lockedUser] = await tx
          .select({ passwordHash: users.passwordHash, disabledAt: users.disabledAt })
          .from(users)
          .where(eq(users.id, row.userId))
          .limit(1)
          .for("update");
        if (!lockedUser || lockedUser.disabledAt || lockedUser.passwordHash !== row.passwordHash) {
          throw new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
        }

        if (replacementPasswordHash) {
          await tx.update(users)
            .set({ passwordHash: replacementPasswordHash, updatedAt: now })
            .where(eq(users.id, row.userId));
        }

        const [lockedMembership] = await tx
          .select({
            orgId: organizationMemberships.orgId,
            role: organizationMemberships.role,
            orgName: organizations.name,
            orgSlug: organizations.slug,
          })
          .from(organizationMemberships)
          .innerJoin(organizations, eq(organizations.id, organizationMemberships.orgId))
          .where(and(eq(organizationMemberships.userId, row.userId), isNull(organizations.deletedAt)))
          .orderBy(organizationMemberships.createdAt, organizationMemberships.orgId)
          .limit(1)
          .for("share");
        if (!lockedMembership) {
          throw new ApiError(403, "NO_ORGANIZATION", "This account does not belong to an active organization.");
        }

        await tx.insert(sessions).values({
          id: sessionId,
          tokenHash: sha256(sessionToken),
          userId: row.userId,
          orgId: lockedMembership.orgId,
          ipHash: hashIp(meta.ip),
          userAgent: sanitizeUserAgent(meta.userAgent),
          expiresAt,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });

        const automaticallyRevoked = await this.trimActiveSessions(tx as any, row.userId, sessionId, now);
        await tx.insert(auditEvents).values([
          {
            id: newId("audit"),
            orgId: lockedMembership.orgId,
            actorType: "user",
            actorId: row.userId,
            action: "auth.session.created",
            resourceType: "session",
            resourceId: sessionId,
            requestId: meta.requestId,
            metadata: { reason: "login", automaticallyRevokedCount: automaticallyRevoked.length },
          },
          ...automaticallyRevoked.map((revoked) => ({
            id: newId("audit"),
            orgId: revoked.orgId,
            actorType: "user" as const,
            actorId: row.userId,
            action: "auth.session.revoked",
            resourceType: "session",
            resourceId: revoked.id,
            requestId: meta.requestId,
            metadata: { reason: "active_session_limit" },
          })),
        ]);

        const organizationList = await this.listOrganizationMemberships(tx as any, row.userId);
        return { membership: lockedMembership, organizations: organizationList };
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "NO_ORGANIZATION") {
        await this.loginAttempts.clear(emailNormalized);
      }
      throw error;
    }

    await this.loginAttempts.clear(emailNormalized);
    const principal = principalFor(sessionId, row.userId, committed.membership.orgId, committed.membership.role, row.emailVerifiedAt !== null);
    return {
      sessionToken,
      expiresAt,
      principal,
      user: { id: row.userId, email: row.email, firstName: row.firstName, lastName: row.lastName, emailVerified: row.emailVerifiedAt !== null },
      organization: {
        id: committed.membership.orgId,
        name: committed.membership.orgName,
        slug: committed.membership.orgSlug,
      },
      role: committed.membership.role,
      permissions: permissionsForRole(committed.membership.role),
      organizations: committed.organizations,
      session: {
        id: sessionId,
        expiresAt: expiresAt.toISOString(),
        idleExpiresAt: idleExpiry(now, expiresAt).toISOString(),
      },
    };
  }

  /**
   * Finishes a login that stopped at the second factor.
   *
   * The challenge proves the password was already accepted; the code proves possession of the factor. The
   * session is issued through the same path an ordinary login uses.
   */
  async completeMfaLogin(challengeToken: string, code: string, meta: RequestMeta): Promise<AuthResult> {
    const { userId } = await this.mfa.consumeChallenge(challengeToken, code);
    const [row] = await this.database.db
      .select({
        userId: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        passwordHash: users.passwordHash,
        disabledAt: users.disabledAt,
        emailVerifiedAt: users.emailVerifiedAt,
        emailNormalized: users.emailNormalized,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    // Disabled between the password and the code: the half-finished login grants nothing.
    if (!row || row.disabledAt) throw new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");

    return this.issueSessionForAuthenticatedUser(row, meta, row.emailNormalized);
  }

  async authenticateSession(rawToken: string | undefined): Promise<Principal> {
    if (!rawToken) throw Errors.unauthorized();
    const tokenHash = sha256(rawToken);
    const [session] = await this.database.db
      .select({
        sessionId: sessions.id,
        state: sessions.state,
        userId: sessions.userId,
        orgId: sessions.orgId,
        role: organizationMemberships.role,
        disabledAt: users.disabledAt,
        // Production readiness R3 slice 2: the session lookup already joins `users`, so carrying verification
        // state costs one column rather than a query on every request.
        emailVerifiedAt: users.emailVerifiedAt,
        // Production readiness R3 slice 5: both halves of "must this person hold a second factor, and do
        // they?" come from joins this lookup already performs.
        organizationRequiresMfa: organizations.requireMfa,
        mfaVerifiedAt: userMfaFactors.verifiedAt,
        orgDeletedAt: organizations.deletedAt,
        expiresAt: sessions.expiresAt,
        lastSeenAt: sessions.lastSeenAt,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .innerJoin(
        organizationMemberships,
        and(
          eq(organizationMemberships.orgId, sessions.orgId),
          eq(organizationMemberships.userId, sessions.userId),
        ),
      )
      .innerJoin(organizations, eq(organizations.id, sessions.orgId))
      .leftJoin(userMfaFactors, eq(userMfaFactors.userId, sessions.userId))
      .where(eq(sessions.tokenHash, tokenHash))
      .limit(1);

    if (!session || session.state !== "active") {
      throw Errors.unauthorized("Your session is invalid or has expired.");
    }

    // Computed SQL expressions are not decoded through the column timestamp mapper by
    // postgres-js/Drizzle, so clock_timestamp() can arrive as an ISO string at runtime.
    const now = coerceDatabaseDate(session.authorityNow);
    const expiration = expiryReason(session.lastSeenAt, session.expiresAt, now);
    if (session.disabledAt || session.orgDeletedAt || expiration) {
      if (expiration) await this.revokeExpiredSessionById(session.sessionId, expiration);
      throw Errors.unauthorized("Your session is invalid or has expired.");
    }

    if (session.lastSeenAt.getTime() <= now.getTime() - env().SESSION_TOUCH_INTERVAL_SECONDS * 1_000) {
      await this.database.db.update(sessions)
        .set({ lastSeenAt: sql`LEAST(clock_timestamp(), ${sessions.expiresAt})`, updatedAt: sql`clock_timestamp()` })
        .where(and(
          eq(sessions.id, session.sessionId),
          eq(sessions.state, "active"),
          sql`${sessions.expiresAt} > clock_timestamp()`,
          sql`${sessions.lastSeenAt} > clock_timestamp() - make_interval(secs => ${env().SESSION_IDLE_TTL_SECONDS})`,
        ));
    }

    return principalFor(
      session.sessionId,
      session.userId,
      session.orgId,
      session.role,
      session.emailVerifiedAt !== null,
      session.organizationRequiresMfa && session.mfaVerifiedAt === null,
    );
  }

  async logout(rawToken: string | undefined, requestId?: string): Promise<void> {
    if (!rawToken) return;
    const tokenHash = sha256(rawToken);
    const [row] = await this.database.db
      .select({ id: sessions.id, userId: sessions.userId, orgId: sessions.orgId })
      .from(sessions)
      .where(and(eq(sessions.tokenHash, tokenHash), eq(sessions.state, "active")))
      .limit(1);
    if (!row) return;

    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const revoked = await tx.update(sessions)
        .set({ state: "revoked", revokedAt: now, revokedReason: "logout", updatedAt: now })
        .where(and(eq(sessions.id, row.id), eq(sessions.state, "active")))
        .returning({ id: sessions.id });
      if (revoked.length === 0) return;
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: row.orgId,
        actorType: "user",
        actorId: row.userId,
        action: "auth.session.revoked",
        resourceType: "session",
        resourceId: row.id,
        requestId,
        metadata: { reason: "logout" },
      });
    });
  }

  async logoutAll(principal: Principal, requestId?: string): Promise<number> {
    const userId = requireSessionUser(principal);
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`select id from users where id = ${userId} for update`);
      const now = await databaseAuthorityNow(tx);
      const revoked = await tx.update(sessions)
        .set({ state: "revoked", revokedAt: now, revokedReason: "logout_all", updatedAt: now })
        .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")))
        .returning({ id: sessions.id, orgId: sessions.orgId });
      const byOrg = new Map<string, string[]>();
      for (const row of revoked) byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.id]);
      if (byOrg.size > 0) {
        await tx.insert(auditEvents).values([...byOrg.entries()].map(([orgId, sessionIds]) => ({
          id: newId("audit"),
          orgId,
          actorType: "user" as const,
          actorId: userId,
          action: "auth.sessions.revoked_all",
          resourceType: "user",
          resourceId: userId,
          requestId,
          metadata: { revokedCount: sessionIds.length, sessionIds },
        })));
      }
      return revoked.length;
    });
  }

  async listSessions(principal: Principal): Promise<SessionSummary[]> {
    const userId = requireSessionUser(principal);
    const rows = await this.database.db
      .select({
        id: sessions.id,
        orgId: sessions.orgId,
        orgName: organizations.name,
        orgSlug: organizations.slug,
        role: organizationMemberships.role,
        userAgent: sessions.userAgent,
        createdAt: sessions.createdAt,
        lastSeenAt: sessions.lastSeenAt,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .innerJoin(organizations, eq(organizations.id, sessions.orgId))
      .innerJoin(
        organizationMemberships,
        and(eq(organizationMemberships.orgId, sessions.orgId), eq(organizationMemberships.userId, sessions.userId)),
      )
      .where(and(
        eq(sessions.userId, userId),
        eq(sessions.state, "active"),
        sql`${sessions.expiresAt} > clock_timestamp()`,
        sql`${sessions.lastSeenAt} > clock_timestamp() - make_interval(secs => ${env().SESSION_IDLE_TTL_SECONDS})`,
        isNull(organizations.deletedAt),
      ))
      .orderBy(desc(sessions.lastSeenAt), desc(sessions.createdAt), sessions.id);

    return rows.map((row) => ({
      id: row.id,
      organization: { id: row.orgId, name: row.orgName, slug: row.orgSlug },
      role: row.role,
      userAgent: row.userAgent,
      createdAt: row.createdAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      idleExpiresAt: idleExpiry(row.lastSeenAt, row.expiresAt).toISOString(),
      current: row.id === principal.sessionId,
    }));
  }

  async revokeSession(principal: Principal, sessionId: string, requestId?: string): Promise<{ current: boolean }> {
    const userId = requireSessionUser(principal);
    const [target] = await this.database.db
      .select({ id: sessions.id, orgId: sessions.orgId })
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), eq(sessions.state, "active")))
      .limit(1);
    if (!target) throw Errors.notFound("session");

    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const revoked = await tx.update(sessions)
        .set({ state: "revoked", revokedAt: now, revokedReason: "user_session_management", updatedAt: now })
        .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), eq(sessions.state, "active")))
        .returning({ id: sessions.id });
      if (revoked.length === 0) throw Errors.notFound("session");
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: target.orgId,
        actorType: "user",
        actorId: userId,
        action: "auth.session.revoked",
        resourceType: "session",
        resourceId: sessionId,
        requestId,
        metadata: { reason: "user_session_management", current: sessionId === principal.sessionId },
      });
    });
    return { current: sessionId === principal.sessionId };
  }

  async switchOrganization(principal: Principal, input: SwitchOrganizationInput, meta: RequestMeta): Promise<AuthResult> {
    const userId = requireSessionUser(principal);
    const currentSessionId = requireSessionId(principal);
    if (input.organizationId === principal.orgId) {
      throw Errors.conflict("ORGANIZATION_ALREADY_ACTIVE", "That organization is already active.");
    }

    const sessionId = newId("session");
    const sessionToken = randomToken(32);

    let committed: {
      expiresAt: Date;
      rotationAt: Date;
      membership: { orgId: string; role: OrgRole; orgName: string; orgSlug: string };
      organizations: OrganizationSummary[];
      user: SessionContext["user"];
    };

    try {
      committed = await this.database.db.transaction(async (tx) => {
        const [lockedUser] = await tx
          .select({
            id: users.id,
            email: users.email,
            firstName: users.firstName,
            lastName: users.lastName,
            disabledAt: users.disabledAt,
            emailVerifiedAt: users.emailVerifiedAt,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .for("update");
        if (!lockedUser || lockedUser.disabledAt) throw Errors.unauthorized("Your account is no longer active.");

        const [lockedSession] = await tx
          .select({ expiresAt: sessions.expiresAt, lastSeenAt: sessions.lastSeenAt })
          .from(sessions)
          .innerJoin(
            organizationMemberships,
            and(
              eq(organizationMemberships.orgId, sessions.orgId),
              eq(organizationMemberships.userId, sessions.userId),
            ),
          )
          .innerJoin(organizations, eq(organizations.id, sessions.orgId))
          .where(and(
            eq(sessions.id, currentSessionId),
            eq(sessions.userId, userId),
            eq(sessions.orgId, principal.orgId),
            eq(sessions.state, "active"),
            isNull(organizations.deletedAt),
          ))
          .limit(1)
          .for("update");
        if (!lockedSession) throw Errors.unauthorized("Your session is no longer active.");

        // PostgreSQL is the authority clock and is sampled only after the session row lock.
        // A host timestamp captured before lock acquisition can be stale by the time this
        // transaction is allowed to rotate the credential.
        const rotationAt = await databaseAuthorityNow(tx);
        if (sessionIsExpired(lockedSession.lastSeenAt, lockedSession.expiresAt, rotationAt)) {
          throw Errors.unauthorized("Your session has expired.");
        }

        const [lockedMembership] = await tx
          .select({
            orgId: organizationMemberships.orgId,
            role: organizationMemberships.role,
            orgName: organizations.name,
            orgSlug: organizations.slug,
          })
          .from(organizationMemberships)
          .innerJoin(organizations, eq(organizations.id, organizationMemberships.orgId))
          .where(and(
            eq(organizationMemberships.userId, userId),
            eq(organizationMemberships.orgId, input.organizationId),
            isNull(organizations.deletedAt),
          ))
          .limit(1)
          .for("share");
        if (!lockedMembership) throw Errors.forbidden("You are not a member of that organization.");

        const expiresAt = lockedSession.expiresAt;
        const old = await tx.update(sessions)
          .set({ state: "revoked", revokedAt: rotationAt, revokedReason: "organization_switch", updatedAt: rotationAt })
          .where(and(eq(sessions.id, currentSessionId), eq(sessions.userId, userId), eq(sessions.state, "active")))
          .returning({ id: sessions.id });
        if (old.length !== 1) throw Errors.unauthorized("Your session is no longer active.");

        await tx.insert(sessions).values({
          id: sessionId,
          tokenHash: sha256(sessionToken),
          userId,
          orgId: lockedMembership.orgId,
          ipHash: hashIp(meta.ip),
          userAgent: sanitizeUserAgent(meta.userAgent),
          expiresAt,
          lastSeenAt: rotationAt,
          createdAt: rotationAt,
          updatedAt: rotationAt,
        });

        const automaticallyRevoked = await this.trimActiveSessions(tx as any, userId, sessionId, rotationAt);
        await tx.insert(auditEvents).values([
          {
            id: newId("audit"),
            orgId: principal.orgId,
            actorType: "user",
            actorId: userId,
            action: "auth.organization_switched_from",
            resourceType: "session",
            resourceId: currentSessionId,
            requestId: meta.requestId,
            metadata: { toOrganizationId: lockedMembership.orgId },
          },
          {
            id: newId("audit"),
            orgId: lockedMembership.orgId,
            actorType: "user",
            actorId: userId,
            action: "auth.organization_switched_to",
            resourceType: "session",
            resourceId: sessionId,
            requestId: meta.requestId,
            metadata: { fromOrganizationId: principal.orgId, automaticallyRevokedCount: automaticallyRevoked.length },
          },
          ...automaticallyRevoked.map((revoked) => ({
            id: newId("audit"),
            orgId: revoked.orgId,
            actorType: "user" as const,
            actorId: userId,
            action: "auth.session.revoked",
            resourceType: "session",
            resourceId: revoked.id,
            requestId: meta.requestId,
            metadata: { reason: "active_session_limit" },
          })),
        ]);

        const organizationList = await this.listOrganizationMemberships(tx as any, userId);
        return {
          expiresAt,
          rotationAt,
          membership: lockedMembership,
          organizations: organizationList,
          user: {
            id: lockedUser.id,
            email: lockedUser.email,
            firstName: lockedUser.firstName,
            lastName: lockedUser.lastName,
            emailVerified: lockedUser.emailVerifiedAt !== null,
          },
        };
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23503", "auth_sessions_membership_fk")) {
        throw Errors.forbidden("You are not a member of that organization.");
      }
      throw error;
    }

    const nextPrincipal = principalFor(sessionId, userId, committed.membership.orgId, committed.membership.role, committed.user.emailVerified);
    return {
      sessionToken,
      expiresAt: committed.expiresAt,
      principal: nextPrincipal,
      user: committed.user,
      organization: {
        id: committed.membership.orgId,
        name: committed.membership.orgName,
        slug: committed.membership.orgSlug,
      },
      role: committed.membership.role,
      permissions: permissionsForRole(committed.membership.role),
      organizations: committed.organizations,
      session: {
        id: sessionId,
        expiresAt: committed.expiresAt.toISOString(),
        idleExpiresAt: idleExpiry(committed.rotationAt, committed.expiresAt).toISOString(),
      },
    };
  }

  async createOrganization(principal: Principal, name: string, meta: RequestMeta): Promise<AuthResult> {
    const userId = requireSessionUser(principal);
    const currentSessionId = requireSessionId(principal);
    const currentOrgId = principal.orgId;
    const orgId = newId("organization");
    const slug = slugify(name, orgId);
    const sessionId = newId("session");
    const sessionToken = randomToken(32);

    const committed = await this.database.db.transaction(async (tx) => {
      const [lockedUser] = await tx
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          disabledAt: users.disabledAt,
          emailVerifiedAt: users.emailVerifiedAt,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
        .for("update");
      if (!lockedUser || lockedUser.disabledAt) throw Errors.unauthorized("Your account is no longer active.");

      // The guard's principal is only an earlier observation. Re-read and lock the exact current
      // session/membership inside the transaction so expiry, revocation, membership deletion and
      // account-disable races all linearize before any new organization is inserted.
      const [lockedSession] = await tx
        .select({
          id: sessions.id,
          expiresAt: sessions.expiresAt,
          lastSeenAt: sessions.lastSeenAt,
        })
        .from(sessions)
        .innerJoin(
          organizationMemberships,
          and(
            eq(organizationMemberships.orgId, sessions.orgId),
            eq(organizationMemberships.userId, sessions.userId),
          ),
        )
        .innerJoin(organizations, eq(organizations.id, sessions.orgId))
        .where(and(
          eq(sessions.id, currentSessionId),
          eq(sessions.userId, userId),
          eq(sessions.orgId, currentOrgId),
          eq(sessions.state, "active"),
          isNull(organizations.deletedAt),
        ))
        .limit(1)
        .for("update");

      // Capture time after the row lock was acquired. A timestamp taken before waiting for a
      // concurrent transaction could authorize a session that expired while this transaction was blocked.
      const rotationAt = await databaseAuthorityNow(tx);
      if (!lockedSession) throw Errors.unauthorized("Your session is no longer active.");
      if (sessionIsExpired(lockedSession.lastSeenAt, lockedSession.expiresAt, rotationAt)) {
        throw Errors.unauthorized("Your session has expired.");
      }

      const old = await tx.update(sessions)
        .set({ state: "revoked", revokedAt: rotationAt, revokedReason: "organization_switch", updatedAt: rotationAt })
        .where(and(
          eq(sessions.id, currentSessionId),
          eq(sessions.userId, userId),
          eq(sessions.orgId, currentOrgId),
          eq(sessions.state, "active"),
        ))
        .returning({ id: sessions.id });
      if (old.length !== 1) throw Errors.unauthorized("Your session is no longer active.");

      // Never refresh the absolute authentication lifetime during organization creation. The
      // successor inherits the exact original deadline; only idle activity advances to rotationAt.
      const expiresAt = lockedSession.expiresAt;
      await tx.insert(organizations).values({ id: orgId, name: name.trim(), slug });
      await tx.insert(organizationMemberships).values({ orgId, userId, role: "owner" });
      await tx.insert(sessions).values({
        id: sessionId,
        tokenHash: sha256(sessionToken),
        userId,
        orgId,
        ipHash: hashIp(meta.ip),
        userAgent: sanitizeUserAgent(meta.userAgent),
        expiresAt,
        lastSeenAt: rotationAt,
        createdAt: rotationAt,
        updatedAt: rotationAt,
      });

      const automaticallyRevoked = await this.trimActiveSessions(tx as any, userId, sessionId, rotationAt);
      await tx.insert(auditEvents).values([
        {
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId,
          action: "organization.created",
          resourceType: "organization",
          resourceId: orgId,
          requestId: meta.requestId,
          metadata: { name: name.trim(), source: "dashboard" },
        },
        {
          id: newId("audit"),
          orgId: currentOrgId,
          actorType: "user",
          actorId: userId,
          action: "auth.organization_switched_from",
          resourceType: "session",
          resourceId: currentSessionId,
          requestId: meta.requestId,
          metadata: { toOrganizationId: orgId, reason: "organization_created" },
        },
        {
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId,
          action: "auth.organization_switched_to",
          resourceType: "session",
          resourceId: sessionId,
          requestId: meta.requestId,
          metadata: {
            fromOrganizationId: currentOrgId,
            createdOrganization: true,
            automaticallyRevokedCount: automaticallyRevoked.length,
          },
        },
        ...automaticallyRevoked.map((revoked) => ({
          id: newId("audit"),
          orgId: revoked.orgId,
          actorType: "user" as const,
          actorId: userId,
          action: "auth.session.revoked",
          resourceType: "session",
          resourceId: revoked.id,
          requestId: meta.requestId,
          metadata: { reason: "active_session_limit" },
        })),
      ]);

      // Assemble every value needed for the response before commit. Any failure here rolls back the
      // organization, owner membership, successor session, old-session revocation and audit rows.
      const organizationList = await this.listOrganizationMemberships(tx as any, userId);
      return {
        expiresAt,
        rotationAt,
        organizations: organizationList,
        user: {
          id: lockedUser.id,
          email: lockedUser.email,
          firstName: lockedUser.firstName,
          lastName: lockedUser.lastName,
          emailVerified: lockedUser.emailVerifiedAt !== null,
        },
      };
    });

    const nextPrincipal = principalFor(sessionId, userId, orgId, "owner", committed.user.emailVerified);
    return {
      sessionToken,
      expiresAt: committed.expiresAt,
      principal: nextPrincipal,
      user: committed.user,
      organization: { id: orgId, name: name.trim(), slug },
      role: "owner",
      permissions: permissionsForRole("owner"),
      organizations: committed.organizations,
      session: {
        id: sessionId,
        expiresAt: committed.expiresAt.toISOString(),
        idleExpiresAt: idleExpiry(committed.rotationAt, committed.expiresAt).toISOString(),
      },
    };
  }

  async revokeExpiredSessions(): Promise<number> {
    const rows = await this.database.db.update(sessions)
      .set({
        state: "revoked",
        revokedAt: sql`clock_timestamp()`,
        revokedReason: sql`CASE WHEN ${sessions.expiresAt} <= clock_timestamp() THEN 'absolute_expired' ELSE 'idle_expired' END`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(
        eq(sessions.state, "active"),
        sql`(${sessions.expiresAt} <= clock_timestamp() OR ${sessions.lastSeenAt} <= clock_timestamp() - make_interval(secs => ${env().SESSION_IDLE_TTL_SECONDS}))`,
      ))
      .returning({ id: sessions.id });
    return rows.length;
  }

  async purgeRevokedSessions(): Promise<number> {
    const rows = await this.database.db.delete(sessions)
      .where(and(
        eq(sessions.state, "revoked"),
        sql`${sessions.revokedAt} < clock_timestamp() - make_interval(days => ${env().SESSION_REVOKED_RETENTION_DAYS})`,
      ))
      .returning({ id: sessions.id });
    return rows.length;
  }

  async me(principal: Principal): Promise<SessionContext> {
    return this.buildSessionContext(principal);
  }

  private async buildSessionContext(principal: Principal): Promise<SessionContext> {
    const userId = requireSessionUser(principal);
    const sessionId = requireSessionId(principal);
    const [row] = await this.database.db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        emailVerifiedAt: users.emailVerifiedAt,
        orgId: organizations.id,
        orgName: organizations.name,
        orgSlug: organizations.slug,
        role: organizationMemberships.role,
        expiresAt: sessions.expiresAt,
        lastSeenAt: sessions.lastSeenAt,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
      .from(users)
      .innerJoin(
        organizationMemberships,
        and(eq(organizationMemberships.userId, users.id), eq(organizationMemberships.orgId, principal.orgId)),
      )
      .innerJoin(organizations, eq(organizations.id, principal.orgId))
      .innerJoin(sessions, and(eq(sessions.id, sessionId), eq(sessions.userId, users.id), eq(sessions.orgId, organizations.id)))
      .where(and(eq(users.id, userId), eq(sessions.state, "active"), isNull(users.disabledAt), isNull(organizations.deletedAt)))
      .limit(1);
    if (!row) throw Errors.unauthorized();
    const now = row.authorityNow;
    const expiration = expiryReason(row.lastSeenAt, row.expiresAt, now);
    if (expiration) {
      await this.revokeExpiredSessionById(sessionId, expiration);
      throw Errors.unauthorized("Your session is invalid or has expired.");
    }

    const orgRows = await this.database.db
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug, role: organizationMemberships.role })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.orgId))
      .where(and(eq(organizationMemberships.userId, userId), isNull(organizations.deletedAt)))
      .orderBy(organizationMemberships.createdAt, organizations.id);

    return {
      user: { id: row.id, email: row.email, firstName: row.firstName, lastName: row.lastName, emailVerified: row.emailVerifiedAt !== null },
      organization: { id: row.orgId, name: row.orgName, slug: row.orgSlug },
      role: row.role,
      permissions: permissionsForRole(row.role),
      organizations: orgRows,
      session: {
        id: sessionId,
        expiresAt: row.expiresAt.toISOString(),
        idleExpiresAt: idleExpiry(row.lastSeenAt, row.expiresAt).toISOString(),
      },
    };
  }

  private async listOrganizationMemberships(tx: any, userId: string): Promise<OrganizationSummary[]> {
    return tx
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug, role: organizationMemberships.role })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.orgId))
      .where(and(eq(organizationMemberships.userId, userId), isNull(organizations.deletedAt)))
      .orderBy(organizationMemberships.createdAt, organizations.id);
  }

  private async revokeExpiredSessionById(
    sessionId: string,
    reason: "idle_expired" | "absolute_expired",
  ): Promise<void> {
    const stillExpired = reason === "absolute_expired"
      ? sql`${sessions.expiresAt} <= clock_timestamp()`
      : sql`${sessions.lastSeenAt} <= clock_timestamp() - make_interval(secs => ${env().SESSION_IDLE_TTL_SECONDS})`;
    await this.database.db.update(sessions)
      .set({
        state: "revoked",
        revokedAt: sql`clock_timestamp()`,
        revokedReason: reason,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(sessions.id, sessionId), eq(sessions.state, "active"), stillExpired));
  }

  private async trimActiveSessions(
    tx: any,
    userId: string,
    preserveSessionId: string,
    now: Date,
  ): Promise<Array<{ id: string; orgId: string }>> {
    const idleCutoff = new Date(now.getTime() - env().SESSION_IDLE_TTL_SECONDS * 1_000);
    await tx.update(sessions)
      .set({
        state: "revoked",
        revokedAt: now,
        revokedReason: sql`CASE WHEN ${sessions.expiresAt} <= ${now.toISOString()} THEN 'absolute_expired' ELSE 'idle_expired' END`,
        updatedAt: now,
      })
      .where(and(
        eq(sessions.userId, userId),
        eq(sessions.state, "active"),
        sql`(${sessions.expiresAt} <= ${now.toISOString()} OR ${sessions.lastSeenAt} <= ${idleCutoff.toISOString()})`,
      ));

    const active = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")))
      .orderBy(desc(sessions.createdAt), desc(sessions.id));
    const max = env().SESSION_MAX_ACTIVE_PER_USER;
    if (active.length <= max) return [];

    const ordered = [
      preserveSessionId,
      ...active.map((row: { id: string }) => row.id).filter((id: string) => id !== preserveSessionId),
    ];
    const revokeIds = ordered.slice(max);
    if (revokeIds.length === 0) return [];
    return tx.update(sessions)
      .set({ state: "revoked", revokedAt: now, revokedReason: "active_session_limit", updatedAt: now })
      .where(and(eq(sessions.userId, userId), inArray(sessions.id, revokeIds), eq(sessions.state, "active")))
      .returning({ id: sessions.id, orgId: sessions.orgId });
  }
}

function requireSessionUser(principal: Principal): string {
  if (principal.authType !== "session" || !principal.userId) throw Errors.unauthorized();
  return principal.userId;
}

function requireSessionId(principal: Principal): string {
  if (principal.authType !== "session" || !principal.sessionId) throw Errors.unauthorized();
  return principal.sessionId;
}
