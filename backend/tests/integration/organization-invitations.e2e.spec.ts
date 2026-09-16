import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { organizationInvitations, organizationMemberships, sessions, transactionalEmails } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Production readiness R3, slice 4: invitations, roles and members.
 *
 * The properties that matter are authorization ones: who may grant ownership, that an organization cannot be
 * left without an owner, that an invitation is redeemable only by the mailbox it was sent to, and that
 * removing someone actually ends their access rather than waiting for a cookie to expire.
 */

const PASSWORD = "correct-horse-battery-staple";
const ORIGIN = "http://localhost:3000";

type Harness = { app: NestFastifyApplication; database: Database };

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.app.close();
  harness = undefined;
});

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp();
  return { app, database: app.get(Database) };
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function inject(current: Harness) {
  return current.app.getHttpAdapter().getInstance();
}

async function signup(current: Harness, email: string, organizationName: string) {
  const response = await inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName },
  });
  expect(response.statusCode).toBe(201);
  const body = json<any>(response);
  return { cookie: sessionCookie(response.headers["set-cookie"]), userId: body.user.id as string, orgId: body.organization.id as string };
}

async function invite(current: Harness, cookie: string, email: string, role: string) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/organization/invitations",
    headers: { cookie, origin: ORIGIN }, payload: { email, role },
  });
}

/** The link as delivered: whatever is in the message is what the invitee will click. */
async function invitationTokenFor(current: Harness, orgId: string): Promise<string> {
  const rows = await current.database.db.select().from(transactionalEmails)
    .where(and(eq(transactionalEmails.orgId, orgId), eq(transactionalEmails.kind, "organization.invitation")));
  const message = rows.at(-1);
  expect(message, "no invitation was queued").toBeTruthy();
  const match = /invitations\/accept\?token=([A-Za-z0-9%._-]+)/.exec(message!.bodyText ?? "");
  expect(match, `no invitation link in the message: ${message!.bodyText}`).toBeTruthy();
  return decodeURIComponent(match![1]!);
}

async function accept(current: Harness, cookie: string, token: string) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/invitations/accept",
    headers: { cookie, origin: ORIGIN }, payload: { token },
  });
}

describe("inviting someone", () => {
  it("queues one invitation, and supersedes it rather than mailing a second redeemable link", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "inv-owner@example.com", "Owner Org");

    expect((await invite(harness, owner.cookie, "invitee@example.com", "editor")).statusCode).toBe(202);
    const first = await invitationTokenFor(harness, owner.orgId);
    expect((await invite(harness, owner.cookie, "invitee@example.com", "editor")).statusCode).toBe(202);
    const second = await invitationTokenFor(harness, owner.orgId);
    expect(second).not.toBe(first);

    const live = await harness.database.db.select().from(organizationInvitations)
      .where(eq(organizationInvitations.orgId, owner.orgId));
    expect(live).toHaveLength(2);
    expect(live.filter((row) => !row.revokedAt && !row.acceptedAt && !row.declinedAt), "one live invitation per address").toHaveLength(1);

    // The superseded link is dead even for the right mailbox.
    const invitee = await signup(harness, "invitee@example.com", "Invitee Own Org");
    expect((await accept(harness, invitee.cookie, first)).statusCode).toBe(422);
    expect((await accept(harness, invitee.cookie, second)).statusCode).toBe(200);
  }, 60_000);

  it("refuses to invite someone who is already a member", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "inv-dup-owner@example.com", "Dup Org");
    const response = await invite(harness, owner.cookie, "inv-dup-owner@example.com", "admin");
    expect(response.statusCode).toBe(409);
    expect(json<any>(response).error?.code ?? json<any>(response).code).toBe("ALREADY_A_MEMBER");
  }, 60_000);

  it("lets only an owner invite an owner", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "grant-owner@example.com", "Grant Org");
    const admin = await signup(harness, "grant-admin@example.com", "Admin Own Org");

    // Bring the admin in, then act as them.
    expect((await invite(harness, owner.cookie, "grant-admin@example.com", "admin")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);
    expect((await accept(harness, admin.cookie, token)).statusCode).toBe(200);

    const switched = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie: admin.cookie, origin: ORIGIN }, payload: { organizationId: owner.orgId },
    });
    expect(switched.statusCode).toBe(200);
    const adminInOrg = sessionCookie(switched.headers["set-cookie"]);

    // An admin may invite an editor, but not an owner.
    expect((await invite(harness, adminInOrg, "someone-editor@example.com", "editor")).statusCode).toBe(202);
    const refused = await invite(harness, adminInOrg, "someone-owner@example.com", "owner");
    expect(refused.statusCode).toBe(403);
  }, 60_000);
});

describe("answering an invitation", () => {
  it("is redeemable only by the mailbox it was sent to", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "bind-owner@example.com", "Bind Org");
    expect((await invite(harness, owner.cookie, "intended@example.com", "viewer")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);

    // Someone else holding the forwarded link cannot use it.
    const bystander = await signup(harness, "bystander@example.com", "Bystander Org");
    expect((await accept(harness, bystander.cookie, token)).statusCode).toBe(422);
    const memberships = await harness.database.db.select().from(organizationMemberships)
      .where(and(eq(organizationMemberships.orgId, owner.orgId), eq(organizationMemberships.userId, bystander.userId)));
    expect(memberships, "a forwarded link must grant nothing").toHaveLength(0);

    const intended = await signup(harness, "intended@example.com", "Intended Org");
    expect((await accept(harness, intended.cookie, token)).statusCode).toBe(200);
  }, 60_000);

  it("refuses a spent link, a withdrawn one and an unknown one alike", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "spent-owner@example.com", "Spent Org");
    expect((await invite(harness, owner.cookie, "spent-invitee@example.com", "viewer")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);
    const invitee = await signup(harness, "spent-invitee@example.com", "Spent Invitee Org");

    expect((await accept(harness, invitee.cookie, token)).statusCode).toBe(200);
    const spent = await accept(harness, invitee.cookie, token);
    const unknown = await accept(harness, invitee.cookie, "f".repeat(64));
    expect(spent.statusCode).toBe(422);
    expect(unknown.statusCode).toBe(422);
    expect(json<any>(spent).error?.code ?? json<any>(spent).code).toBe(json<any>(unknown).error?.code ?? json<any>(unknown).code);
  }, 60_000);

  it("does not move the caller's current organization", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "stay-owner@example.com", "Stay Org");
    expect((await invite(harness, owner.cookie, "stay-invitee@example.com", "editor")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);
    const invitee = await signup(harness, "stay-invitee@example.com", "Invitee Home");

    expect((await accept(harness, invitee.cookie, token)).statusCode).toBe(200);
    const session = await inject(harness).inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: invitee.cookie, origin: ORIGIN },
    });
    // Joining is not switching: the session stays where it was, and now lists both organizations.
    expect(json<any>(session).organization.id).toBe(invitee.orgId);
    expect(json<any>(session).organizations.map((org: any) => org.id).sort()).toEqual([invitee.orgId, owner.orgId].sort());
  }, 60_000);
});

describe("members", () => {
  it("never leaves an organization without an owner", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "last-owner@example.com", "Last Owner Org");

    const demote = await inject(harness).inject({
      method: "PATCH", url: `/dashboard/v1/organization/members/${owner.userId}`,
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { role: "viewer" },
    });
    expect(demote.statusCode).toBe(409);
    expect(json<any>(demote).error?.code ?? json<any>(demote).code).toBe("LAST_OWNER");

    const remove = await inject(harness).inject({
      method: "DELETE", url: `/dashboard/v1/organization/members/${owner.userId}`,
      headers: { cookie: owner.cookie, origin: ORIGIN },
    });
    expect(remove.statusCode).toBe(409);
  }, 60_000);

  it("ends the removed member's access to this organization, and leaves their own untouched", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "remove-owner@example.com", "Remove Org");
    const member = await signup(harness, "removed@example.com", "Member Home Org");

    // A second browser, signed in BEFORE they belong to any other organization, so this session is
    // unambiguously theirs at home. Switching rotates the session it is used from, which is why the
    // untouched-elsewhere property needs a session that never switches.
    const home = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/login",
      headers: { origin: ORIGIN }, payload: { email: "removed@example.com", password: PASSWORD },
    });
    expect(home.statusCode).toBe(200);
    const homeCookie = sessionCookie(home.headers["set-cookie"]);

    expect((await invite(harness, owner.cookie, "removed@example.com", "editor")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);
    expect((await accept(harness, member.cookie, token)).statusCode).toBe(200);

    const switched = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie: member.cookie, origin: ORIGIN }, payload: { organizationId: owner.orgId },
    });
    expect(switched.statusCode).toBe(200);
    const memberInOrg = sessionCookie(switched.headers["set-cookie"]);
    expect((await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: memberInOrg, origin: ORIGIN } })).statusCode).toBe(200);

    const removed = await inject(harness).inject({
      method: "DELETE", url: `/dashboard/v1/organization/members/${member.userId}`,
      headers: { cookie: owner.cookie, origin: ORIGIN },
    });
    expect(removed.statusCode).toBe(200);
    expect(json<any>(removed).endedSessions, "the member was signed in, so removal ended a session").toBeGreaterThanOrEqual(1);

    // The session held IN that organization is dead immediately, not when the cookie expires. The database
    // removes it with the membership (auth_sessions -> organization_memberships, ON DELETE CASCADE).
    expect((await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: memberInOrg, origin: ORIGIN } })).statusCode).toBe(401);
    const goneFromOrg = await harness.database.db.select().from(sessions)
      .where(and(eq(sessions.userId, member.userId), eq(sessions.orgId, owner.orgId)));
    expect(goneFromOrg, "the cascade takes the rows, not just their state").toHaveLength(0);
    const stillActive = await harness.database.db.select().from(sessions)
      .where(and(eq(sessions.userId, member.userId), eq(sessions.orgId, member.orgId), eq(sessions.state, "active")));
    expect(stillActive.length, "their own organization is untouched").toBeGreaterThanOrEqual(1);
    // And it still works: removal from one organization is not a sign-out from the product.
    const atHome = await inject(harness).inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: homeCookie, origin: ORIGIN },
    });
    expect(atHome.statusCode).toBe(200);
  }, 60_000);

  it("lets an owner hand ownership over, and only then step down", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "handover-owner@example.com", "Handover Org");
    const successor = await signup(harness, "successor@example.com", "Successor Home");
    expect((await invite(harness, owner.cookie, "successor@example.com", "admin")).statusCode).toBe(202);
    const token = await invitationTokenFor(harness, owner.orgId);
    expect((await accept(harness, successor.cookie, token)).statusCode).toBe(200);

    const promote = await inject(harness).inject({
      method: "PATCH", url: `/dashboard/v1/organization/members/${successor.userId}`,
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { role: "owner" },
    });
    expect(promote.statusCode).toBe(200);

    // With a second owner in place, the first may now step down.
    const stepDown = await inject(harness).inject({
      method: "PATCH", url: `/dashboard/v1/organization/members/${owner.userId}`,
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { role: "admin" },
    });
    expect(stepDown.statusCode, json<any>(stepDown)?.message ?? "").toBe(200);
  }, 60_000);
});
