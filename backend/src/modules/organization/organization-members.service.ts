import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  organizationInvitations,
  organizationMemberships,
  organizations,
  sessions,
  users,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { OrgRole, Principal } from "../../common/http/request-context.js";
import { normalizeEmail, randomToken, sha256 } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TransactionalEmailService } from "../email/transactional-email.service.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/** Seven days: long enough for someone to come back from a week away, short enough not to linger. */
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Unknown, expired, revoked, declined and already-accepted invitations answer identically.
 *
 * Anything else would tell a holder of a stale link whether an organization exists and whether they were
 * once invited to it. The next step is the same in every case: ask for another invitation.
 */
function invalidInvitation(): ApiError {
  return new ApiError(422, "INVITATION_INVALID", "That invitation is no longer valid. Ask for a new one.");
}

export type MemberSummary = {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: OrgRole;
  joinedAt: string;
};

export type InvitationSummary = {
  id: string;
  email: string;
  role: OrgRole;
  state: "pending" | "accepted" | "declined" | "revoked" | "expired";
  invitedByUserId: string | null;
  expiresAt: string;
  createdAt: string;
};

/**
 * Production readiness R3, slice 4: who belongs to an organization, and how they got there.
 *
 * Two rules shape everything here. Only an owner may create or remove another owner, because ownership is
 * the authority that governs billing and every credential. And an organization can never be left without
 * one, so the last owner can be neither demoted nor removed -- an organization with no owner has resources
 * nobody can administer.
 */
@Injectable()
export class OrganizationMembersService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(TransactionalEmailService) private readonly emails: TransactionalEmailService,
  ) {}

  async listMembers(orgId: string): Promise<MemberSummary[]> {
    const rows = await this.database.db.select({
      userId: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      role: organizationMemberships.role,
      joinedAt: organizationMemberships.createdAt,
    })
      .from(organizationMemberships)
      .innerJoin(users, eq(users.id, organizationMemberships.userId))
      .where(and(eq(organizationMemberships.orgId, orgId), isNull(users.disabledAt)))
      .orderBy(organizationMemberships.createdAt, users.id);

    return rows.map((row) => ({ ...row, joinedAt: row.joinedAt.toISOString() }));
  }

  async listInvitations(orgId: string): Promise<InvitationSummary[]> {
    const rows = await this.database.db.select()
      .from(organizationInvitations)
      .where(eq(organizationInvitations.orgId, orgId))
      .orderBy(desc(organizationInvitations.createdAt));

    const now = Date.now();
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      role: row.role,
      state: row.acceptedAt ? "accepted"
        : row.declinedAt ? "declined"
          : row.revokedAt ? "revoked"
            : row.expiresAt.getTime() <= now ? "expired"
              : "pending",
      invitedByUserId: row.invitedByUserId,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * Invites an address to this organization.
   *
   * Re-inviting an address supersedes the live invitation rather than adding a second: two redeemable
   * messages in one inbox is a way to lose track of who was granted what.
   */
  async invite(principal: Principal, input: { email: string; role: OrgRole }, requestId?: string): Promise<{ id: string }> {
    const actorId = this.requireUser(principal);
    this.assertMayGrant(principal, input.role);
    const emailNormalized = normalizeEmail(input.email);

    return this.database.db.transaction(async (tx) => {
      const [existingMember] = await tx.select({ userId: organizationMemberships.userId })
        .from(organizationMemberships)
        .innerJoin(users, eq(users.id, organizationMemberships.userId))
        .where(and(eq(organizationMemberships.orgId, principal.orgId), eq(users.emailNormalized, emailNormalized)))
        .limit(1);
      if (existingMember) {
        throw Errors.conflict("ALREADY_A_MEMBER", "That person is already a member of this organization.");
      }

      const now = await databaseAuthorityNow(tx);
      await tx.update(organizationInvitations)
        .set({ revokedAt: now, revokedByUserId: actorId, updatedAt: now })
        .where(and(
          eq(organizationInvitations.orgId, principal.orgId),
          eq(organizationInvitations.emailNormalized, emailNormalized),
          isNull(organizationInvitations.acceptedAt),
          isNull(organizationInvitations.declinedAt),
          isNull(organizationInvitations.revokedAt),
        ));

      const id = await this.issue(tx, {
        orgId: principal.orgId,
        email: input.email.trim(),
        emailNormalized,
        role: input.role,
        invitedByUserId: actorId,
        now,
      });

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.member.invited",
        resourceType: "invitation",
        resourceId: id,
        requestId,
        // The address is the subject of the record; the token never appears anywhere but the message.
        metadata: { email: input.email.trim(), role: input.role },
      });
      return { id };
    });
  }

  /** Sends the invitation again, on a new token, so a lost message does not mean a lost invitation. */
  async resend(principal: Principal, invitationId: string, requestId?: string): Promise<{ id: string }> {
    const actorId = this.requireUser(principal);
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(organizationInvitations)
        .where(and(eq(organizationInvitations.id, invitationId), eq(organizationInvitations.orgId, principal.orgId)))
        .limit(1);
      if (!row) throw Errors.notFound("invitation");
      if (row.acceptedAt || row.declinedAt || row.revokedAt) {
        throw Errors.conflict("INVITATION_NOT_PENDING", "That invitation has already been answered or withdrawn.");
      }
      this.assertMayGrant(principal, row.role);

      const now = await databaseAuthorityNow(tx);
      // The previous token stops working the moment a new one is issued.
      await tx.update(organizationInvitations)
        .set({ revokedAt: now, revokedByUserId: actorId, updatedAt: now })
        .where(eq(organizationInvitations.id, row.id));

      const id = await this.issue(tx, {
        orgId: principal.orgId,
        email: row.email,
        emailNormalized: row.emailNormalized,
        role: row.role,
        invitedByUserId: actorId,
        now,
      });

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.member.invite_resent",
        resourceType: "invitation",
        resourceId: id,
        requestId,
        metadata: { email: row.email, role: row.role, supersededInvitationId: row.id },
      });
      return { id };
    });
  }

  async revokeInvitation(principal: Principal, invitationId: string, requestId?: string): Promise<void> {
    const actorId = this.requireUser(principal);
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(organizationInvitations)
        .where(and(eq(organizationInvitations.id, invitationId), eq(organizationInvitations.orgId, principal.orgId)))
        .limit(1);
      if (!row) throw Errors.notFound("invitation");
      if (row.acceptedAt || row.declinedAt || row.revokedAt) {
        throw Errors.conflict("INVITATION_NOT_PENDING", "That invitation has already been answered or withdrawn.");
      }
      this.assertMayGrant(principal, row.role);

      const now = await databaseAuthorityNow(tx);
      await tx.update(organizationInvitations)
        .set({ revokedAt: now, revokedByUserId: actorId, updatedAt: now })
        .where(eq(organizationInvitations.id, row.id));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.member.invite_revoked",
        resourceType: "invitation",
        resourceId: row.id,
        requestId,
        metadata: { email: row.email, role: row.role },
      });
    });
  }

  /**
   * Accepts an invitation for the signed-in account.
   *
   * The account must hold the address the invitation was sent to. Forwarding the message therefore hands
   * over nothing: the recipient would need the mailbox as well as the link.
   */
  async accept(principal: Principal, token: string, requestId?: string): Promise<{ orgId: string; role: OrgRole; organizationName: string }> {
    const userId = this.requireUser(principal);
    const tokenHash = sha256(token);

    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select({
        invitation: organizationInvitations,
        organizationName: organizations.name,
        callerEmail: users.emailNormalized,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
        .from(organizationInvitations)
        .innerJoin(organizations, eq(organizations.id, organizationInvitations.orgId))
        .innerJoin(users, eq(users.id, userId))
        .where(eq(organizationInvitations.tokenHash, tokenHash))
        .limit(1);

      if (!row) throw invalidInvitation();
      const invitation = row.invitation;
      if (invitation.acceptedAt || invitation.declinedAt || invitation.revokedAt) throw invalidInvitation();
      if (invitation.expiresAt.getTime() <= new Date(row.authorityNow).getTime()) throw invalidInvitation();
      // The link is for one mailbox, and this account is not it.
      if (row.callerEmail !== invitation.emailNormalized) throw invalidInvitation();

      const spent = await tx.update(organizationInvitations)
        .set({ acceptedAt: sql`clock_timestamp()`, acceptedUserId: userId, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(organizationInvitations.id, invitation.id), isNull(organizationInvitations.acceptedAt)))
        .returning({ id: organizationInvitations.id });
      if (spent.length === 0) throw invalidInvitation();

      // Already a member through another route: the invitation is spent, and the existing role stands rather
      // than being silently rewritten by an older invitation.
      await tx.insert(organizationMemberships)
        .values({ orgId: invitation.orgId, userId, role: invitation.role })
        .onConflictDoNothing();

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: invitation.orgId,
        actorType: "user",
        actorId: userId,
        action: "organization.member.joined",
        resourceType: "user",
        resourceId: userId,
        requestId,
        metadata: { invitationId: invitation.id, role: invitation.role },
      });

      return { orgId: invitation.orgId, role: invitation.role, organizationName: row.organizationName };
    });
  }

  async decline(principal: Principal, token: string, requestId?: string): Promise<void> {
    const userId = this.requireUser(principal);
    const tokenHash = sha256(token);

    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select({
        invitation: organizationInvitations,
        callerEmail: users.emailNormalized,
        authorityNow: sql<Date>`clock_timestamp()`,
      })
        .from(organizationInvitations)
        .innerJoin(users, eq(users.id, userId))
        .where(eq(organizationInvitations.tokenHash, tokenHash))
        .limit(1);

      if (!row) throw invalidInvitation();
      const invitation = row.invitation;
      if (invitation.acceptedAt || invitation.declinedAt || invitation.revokedAt) throw invalidInvitation();
      if (invitation.expiresAt.getTime() <= new Date(row.authorityNow).getTime()) throw invalidInvitation();
      if (row.callerEmail !== invitation.emailNormalized) throw invalidInvitation();

      const spent = await tx.update(organizationInvitations)
        .set({ declinedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(organizationInvitations.id, invitation.id), isNull(organizationInvitations.declinedAt)))
        .returning({ id: organizationInvitations.id });
      if (spent.length === 0) throw invalidInvitation();

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: invitation.orgId,
        actorType: "user",
        actorId: userId,
        action: "organization.member.invite_declined",
        resourceType: "invitation",
        resourceId: invitation.id,
        requestId,
        metadata: { role: invitation.role },
      });
    });
  }

  /** Changes a member's role, protecting the organization's last owner. */
  async changeRole(principal: Principal, targetUserId: string, role: OrgRole, requestId?: string): Promise<void> {
    const actorId = this.requireUser(principal);
    await this.database.db.transaction(async (tx) => {
      const [membership] = await tx.select({ role: organizationMemberships.role })
        .from(organizationMemberships)
        .where(and(eq(organizationMemberships.orgId, principal.orgId), eq(organizationMemberships.userId, targetUserId)))
        .limit(1)
        .for("update");
      if (!membership) throw Errors.notFound("member");
      if (membership.role === role) return;

      // Granting ownership, and taking it away, are both owner-only acts.
      this.assertMayGrant(principal, role);
      this.assertMayGrant(principal, membership.role);
      if (membership.role === "owner") await this.assertNotLastOwner(tx, principal.orgId, targetUserId);

      await tx.update(organizationMemberships)
        .set({ role, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(organizationMemberships.orgId, principal.orgId), eq(organizationMemberships.userId, targetUserId)));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.member.role_changed",
        resourceType: "user",
        resourceId: targetUserId,
        requestId,
        metadata: { from: membership.role, to: role },
      });
    });
  }

  /**
   * Removes a member. Their sessions in this organization end with it.
   *
   * That is enforced by the database, not here: `auth_sessions` references `organization_memberships` on
   * (org_id, user_id) with ON DELETE CASCADE, so deleting the membership deletes exactly those sessions and
   * nothing else -- their other organizations are untouched. Revoking them in application code as well would
   * be a second mechanism for a guarantee that already holds, and it could not even leave a reason behind,
   * since the cascade removes the rows. The count is taken first so the audit record can say how many
   * sessions this ended.
   */
  async removeMember(principal: Principal, targetUserId: string, requestId?: string): Promise<{ endedSessions: number }> {
    const actorId = this.requireUser(principal);
    return this.database.db.transaction(async (tx) => {
      const [membership] = await tx.select({ role: organizationMemberships.role })
        .from(organizationMemberships)
        .where(and(eq(organizationMemberships.orgId, principal.orgId), eq(organizationMemberships.userId, targetUserId)))
        .limit(1)
        .for("update");
      if (!membership) throw Errors.notFound("member");

      this.assertMayGrant(principal, membership.role);
      if (membership.role === "owner") await this.assertNotLastOwner(tx, principal.orgId, targetUserId);

      const active = await tx.select({ id: sessions.id })
        .from(sessions)
        .where(and(
          eq(sessions.userId, targetUserId),
          eq(sessions.orgId, principal.orgId),
          eq(sessions.state, "active"),
        ));

      // The cascade on the membership foreign key takes the sessions with it.
      await tx.delete(organizationMemberships)
        .where(and(eq(organizationMemberships.orgId, principal.orgId), eq(organizationMemberships.userId, targetUserId)));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.member.removed",
        resourceType: "user",
        resourceId: targetUserId,
        requestId,
        metadata: { role: membership.role, endedSessionCount: active.length },
      });

      return { endedSessions: active.length };
    });
  }

  /** Issues a token and queues its message through the outbox, inside the caller's transaction. */
  private async issue(
    tx: Transaction,
    input: { orgId: string; email: string; emailNormalized: string; role: OrgRole; invitedByUserId: string; now: Date },
  ): Promise<string> {
    const id = newId("organizationInvitation");
    const rawToken = randomToken(32);
    const link = `${env().DASHBOARD_ORIGIN}/invitations/accept?token=${encodeURIComponent(rawToken)}`;

    const queued = await this.emails.enqueue({
      kind: "organization.invitation",
      to: input.email,
      subject: "You have been invited to an Acalys organization",
      text: [
        "You have been invited to join an organization on Acalys.",
        "",
        link,
        "",
        "This invitation expires in seven days, and works only for this address.",
        "If you were not expecting it, you can ignore this message.",
      ].join("\n"),
      orgId: input.orgId,
      idempotencyKey: id,
    }, tx);

    await tx.insert(organizationInvitations).values({
      id,
      orgId: input.orgId,
      email: input.email,
      emailNormalized: input.emailNormalized,
      role: input.role,
      invitedByUserId: input.invitedByUserId,
      tokenHash: sha256(rawToken),
      expiresAt: new Date(input.now.getTime() + INVITATION_TTL_MS),
      transactionalEmailId: queued.id,
    });
    return id;
  }

  async listSecurity(orgId: string): Promise<{ requireMfa: boolean }> {
    const [row] = await this.database.db.select({ requireMfa: organizations.requireMfa })
      .from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!row) throw Errors.notFound("organization");
    return { requireMfa: row.requireMfa };
  }

  /**
   * Turns the organization's second-factor requirement on or off.
   *
   * Owner-only, like ownership itself: it decides what everyone else must do to keep working, and an admin
   * who could impose it could also lift it. Turning it ON does not sign anyone out — existing sessions keep
   * reading and are refused only when they try to change something, which is a rule people can act on rather
   * than a surprise lockout.
   */
  async setSecurity(principal: Principal, input: { requireMfa: boolean }, requestId?: string): Promise<{ requireMfa: boolean }> {
    const actorId = this.requireUser(principal);
    if (principal.role !== "owner") {
      throw Errors.forbidden("Only an owner can change the organization's security requirements.");
    }

    return this.database.db.transaction(async (tx) => {
      const [before] = await tx.select({ requireMfa: organizations.requireMfa })
        .from(organizations).where(eq(organizations.id, principal.orgId)).limit(1).for("update");
      if (!before) throw Errors.notFound("organization");
      if (before.requireMfa === input.requireMfa) return { requireMfa: input.requireMfa };

      await tx.update(organizations)
        .set({ requireMfa: input.requireMfa, updatedAt: sql`clock_timestamp()` })
        .where(eq(organizations.id, principal.orgId));

      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId: principal.orgId,
        actorType: "user",
        actorId,
        action: "organization.security.mfa_requirement_changed",
        resourceType: "organization",
        resourceId: principal.orgId,
        requestId,
        metadata: { from: before.requireMfa, to: input.requireMfa },
      });
      return { requireMfa: input.requireMfa };
    });
  }

  private requireUser(principal: Principal): string {
    if (principal.authType !== "session" || !principal.userId) {
      throw Errors.forbidden("Managing members requires a dashboard user identity.");
    }
    return principal.userId;
  }

  /** Ownership is granted and withdrawn by owners alone; an admin manages every other role. */
  private assertMayGrant(principal: Principal, role: OrgRole): void {
    if (role === "owner" && principal.role !== "owner") {
      throw Errors.forbidden("Only an owner can grant or withdraw ownership.");
    }
  }

  /** An organization without an owner has resources nobody can administer. */
  private async assertNotLastOwner(tx: Transaction, orgId: string, targetUserId: string): Promise<void> {
    const owners = await tx.select({ userId: organizationMemberships.userId })
      .from(organizationMemberships)
      .where(and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.role, "owner")));
    const remaining = owners.filter((owner) => owner.userId !== targetUserId);
    if (remaining.length === 0) {
      throw Errors.conflict("LAST_OWNER", "An organization must keep at least one owner. Make someone else an owner first.");
    }
  }
}
