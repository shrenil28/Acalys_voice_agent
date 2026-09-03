import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { squadHandoffDestinations, squadMembers, squads } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Round C.4 -- the coherence protocol `squads.revision` is asked to carry.
 *
 * Admission freezes a Call's Squad universe under READ COMMITTED, where one transaction is NOT
 * one snapshot. The universe is trusted as a single point in time because every Squad is read
 * `FOR SHARE` and its `revision` is re-verified before commit. That argument is only as strong as
 * one invariant:
 *
 *   EVERY write that can change a Squad's RESOLVED GRAPH takes the `squads` row lock and bumps
 *   `squads.revision`.
 *
 * If any composition write -- a member, a member's assistantOverrides, a handoff tool, a
 * destination, a destination's overrides, the entry member, membersOverrides -- could land
 * without touching the parent row, then a reader could lock revision 7, watch a child row change
 * beneath it, re-verify 7, and freeze a mixed universe while believing it coherent.
 *
 * The invariant is enforced by service code, not by the database, so every mutation path is
 * exercised here rather than argued about. A proof resting on metadata is only as strong as
 * every writer participating in the protocol.
 */

const json = <T>(response: { body: string }): T => JSON.parse(response.body) as T;
const PASSWORD = "correct-horse-battery-staple";

describe.sequential("squads.revision coherence protocol", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let cookie = "";
  let token = "";
  let orgId = "";
  let alphaId = "";
  let betaId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "revision-coherence@example.com", password: PASSWORD, organizationName: "Revision Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
    const createAssistant = async (name: string) => {
      const response = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
      expect(response.statusCode).toBe(201);
      return json<any>(response).id as string;
    };
    alphaId = await createAssistant("Revision Alpha");
    betaId = await createAssistant("Revision Beta");
    const key = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "revision-api", scopes: ["squad:read", "squad:write"] },
    });
    expect(key.statusCode).toBe(201);
    token = json<any>(key).token;
  });

  afterAll(async () => { await app?.close(); });

  async function revisionOf(squadId: string): Promise<number> {
    const [row] = await db.db.select({ revision: squads.revision })
      .from(squads).where(and(eq(squads.orgId, orgId), eq(squads.id, squadId))).limit(1);
    return row!.revision;
  }

  async function newSquad(label: string): Promise<{ id: string; revision: number }> {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Revision ${label}`,
        entryMemberName: "alpha",
        members: [
          { assistantId: alphaId, memberName: "alpha" },
          { assistantId: betaId, memberName: "beta" },
        ],
      },
    });
    expect(response.statusCode).toBe(201);
    const id = json<any>(response).id as string;
    return { id, revision: await revisionOf(id) };
  }

  /**
   * Every mutation path, asserted to move the coherence token.
   *
   * Written as a table rather than one test per path so that a NEW mutation endpoint added later
   * is a visible omission from this list, not a silently unprotected write.
   */
  const graphChangingWrites: Array<{
    what: string;
    apply: (squadId: string, etag: string) => Promise<{ statusCode: number; headers: Record<string, unknown> }>;
  }> = [
    {
      what: "membersOverrides (the Squad-wide override layer)",
      apply: (squadId, etag) => inject({
        method: "PATCH", url: `/dashboard/v1/squads/${squadId}`,
        headers: { cookie, "if-match": etag },
        payload: { overrides: { voice: { voiceId: "changed" } } },
      }) as never,
    },
    {
      what: "the entry member",
      apply: (squadId, etag) => inject({
        method: "PATCH", url: `/dashboard/v1/squads/${squadId}`,
        headers: { cookie, "if-match": etag },
        payload: { entryMemberName: "beta" },
      }) as never,
    },
    {
      what: "Squad-declared variables",
      apply: (squadId, etag) => inject({
        method: "PATCH", url: `/dashboard/v1/squads/${squadId}`,
        headers: { cookie, "if-match": etag },
        payload: { variables: [{ name: "tier", value: "gold" }] },
      }) as never,
    },
    {
      what: "the handoff policy",
      apply: (squadId, etag) => inject({
        method: "PATCH", url: `/dashboard/v1/squads/${squadId}`,
        headers: { cookie, "if-match": etag },
        payload: { handoffPolicy: { maxHandoffsPerCall: 3 } },
      }) as never,
    },
    {
      what: "composition: members and their assistantOverrides",
      apply: (squadId, etag) => inject({
        method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
        headers: { cookie, "if-match": etag },
        payload: {
          members: [
            { assistantId: alphaId, memberName: "alpha", assistantOverrides: { voice: { voiceId: "member-set" } } },
            { assistantId: betaId, memberName: "beta" },
          ],
        },
      }) as never,
    },
    {
      what: "composition: handoff tools and destination overrides",
      apply: (squadId, etag) => inject({
        method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
        headers: { cookie, "if-match": etag },
        payload: {
          members: [
            {
              assistantId: alphaId, memberName: "alpha",
              handoffTools: [{
                name: "to_beta",
                destinations: [{
                  kind: "member", toMemberName: "beta",
                  assistantOverrides: { voice: { voiceId: "destination-set" } },
                }],
              }],
            },
            { assistantId: betaId, memberName: "beta" },
          ],
        },
      }) as never,
    },
    {
      what: "the public PATCH surface (membersOverrides through /squad)",
      apply: (squadId) => inject({
        method: "PATCH", url: `/squad/${squadId}`,
        headers: { authorization: `Bearer ${token}` },
        payload: {
          membersOverrides: { voice: { voiceId: "public-set" } },
          members: [
            { assistantId: alphaId, assistantOverrides: {} },
            { assistantId: betaId, assistantOverrides: {} },
          ],
        },
      }) as never,
    },
  ];

  for (const write of graphChangingWrites) {
    it(`bumps the revision when changing ${write.what}`, async () => {
      const squad = await newSquad(write.what.slice(0, 12));
      const before = await inject({
        method: "GET", url: `/dashboard/v1/squads/${squad.id}`, headers: { cookie },
      });
      expect(before.statusCode).toBe(200);

      const response = await write.apply(squad.id, before.headers.etag as string);
      expect(response.statusCode).toBeLessThan(300);

      const after = await revisionOf(squad.id);
      /**
       * Strictly greater. A writer that changed the graph without moving the token would let an
       * admission re-verify an unchanged revision and freeze a universe that no longer matches
       * the control plane -- coherent by the metadata, wrong in fact.
       */
      expect(after).toBeGreaterThan(squad.revision);
    });
  }

  it("actually PERSISTS a handoff-policy-only change, and does not silently discard it", async () => {
    /**
     * Regression for a real data-loss defect this coherence audit surfaced.
     *
     * The no-op guard compared a hand-listed subset of fields and omitted `handoffPolicy`, so a
     * PATCH changing only the policy matched on every listed field, took the early return, and
     * was DISCARDED -- HTTP 200, no change, no revision bump. The operator had no way to know.
     *
     * The guard now compares every key it is about to write, so the next field added cannot go
     * missing the same way.
     */
    const squad = await newSquad("policy");
    const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${squad.id}`, headers: { cookie } });
    expect(json<any>(before).handoffPolicy.maxHandoffsPerCall).toBe(25);

    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie, "if-match": before.headers.etag as string },
      payload: { handoffPolicy: { maxHandoffsPerCall: 3 } },
    });
    expect(patched.statusCode).toBe(200);

    const after = await inject({ method: "GET", url: `/dashboard/v1/squads/${squad.id}`, headers: { cookie } });
    expect(json<any>(after).handoffPolicy.maxHandoffsPerCall).toBe(3);
    expect(await revisionOf(squad.id)).toBeGreaterThan(squad.revision);
  });

  it("still refuses to burn a revision on a genuine no-op", async () => {
    // The guard must stay a guard: re-saving an unchanged form must not invalidate every other
    // open editor's ETag, which is why it exists at all.
    const squad = await newSquad("noop");
    const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${squad.id}`, headers: { cookie } });
    const response = await inject({
      method: "PATCH", url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie, "if-match": before.headers.etag as string },
      payload: { name: json<any>(before).name },
    });
    expect(response.statusCode).toBe(200);
    expect(await revisionOf(squad.id)).toBe(squad.revision);
  });

  it("bumps the revision on delete, so a frozen universe cannot silently outlive its Squad", async () => {
    const squad = await newSquad("delete");
    const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${squad.id}`, headers: { cookie } });
    const response = await inject({
      method: "DELETE", url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie, "if-match": before.headers.etag as string },
    });
    expect(response.statusCode).toBeLessThan(300);
    expect(await revisionOf(squad.id)).toBeGreaterThan(squad.revision);
  });

  it("leaves no composition row reachable without its parent Squad row", async () => {
    /**
     * The structural half of the argument. Locking `squads` only protects composition if every
     * composition row is REACHED through a Squad -- a member or destination belonging to no Squad
     * would be a graph fragment no lock covers.
     */
    const squad = await newSquad("orphan");
    const members = await db.db.select({ id: squadMembers.id, squadId: squadMembers.squadId })
      .from(squadMembers).where(eq(squadMembers.squadId, squad.id));
    expect(members.length).toBeGreaterThan(0);
    expect(members.every((row) => row.squadId === squad.id)).toBe(true);

    const orphanedMembers = await db.db.execute(
      `SELECT count(*)::int AS n FROM squad_members m
         LEFT JOIN squads s ON s.id = m.squad_id AND s.org_id = m.org_id
        WHERE s.id IS NULL` as never,
    );
    expect(Number((orphanedMembers as unknown as Array<{ n: number }>)[0]!.n)).toBe(0);

    const orphanedDestinations = await db.db.execute(
      `SELECT count(*)::int AS n FROM squad_handoff_destinations d
         LEFT JOIN squad_handoff_tools t ON t.id = d.handoff_tool_id AND t.org_id = d.org_id
        WHERE t.id IS NULL` as never,
    );
    expect(Number((orphanedDestinations as unknown as Array<{ n: number }>)[0]!.n)).toBe(0);
    void squadHandoffDestinations;
  });
});
