import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callRuntimeSquadGraphs, calls, squadHandoffDestinations, squads,
} from "../../src/common/db/schema.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Round C.4 -- the frozen Squad universe, against real PostgreSQL.
 *
 * The invariant:
 *
 *   Every Squad a Call can statically reach is frozen at admission, atomically with the Call's
 *   resolution, and the runtime resolves an entered Squad from that frozen state alone. Editing
 *   or deleting the control plane afterwards cannot reach a Call already admitted.
 */

const PASSWORD = "correct-horse-battery-staple";
const json = <T>(r: { body: string }): T => JSON.parse(r.body) as T;

describe.sequential("frozen Call Squad universe", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let resolver: RuntimeSquadResolutionService;
  let cookie = "";
  let orgId = "";
  let alphaId = "";
  let betaId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    resolver = app.get(RuntimeSquadResolutionService);
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "universe@example.com", password: PASSWORD, organizationName: "Universe Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
    const assistant = async (name: string) => {
      const created = await inject({
        method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
      });
      expect(created.statusCode).toBe(201);
      const id = json<any>(created).id as string;
      // A Call resolves to a PUBLISHED version, so an unpublished Assistant cannot be admitted.
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${id}/publish`,
        headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
      });
      expect(published.statusCode).toBe(200);
      return id;
    };
    alphaId = await assistant("Universe Alpha");
    betaId = await assistant("Universe Beta");
  });

  afterAll(async () => { await app?.close(); });

  async function plainSquad(name: string): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name, entryMemberName: "greeter",
        members: [
          { assistantId: alphaId, memberName: "greeter" },
          { assistantId: betaId, memberName: "specialist" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    return json<any>(created).id as string;
  }

  async function squadReaching(
    name: string,
    toSquadId: string,
    squadOverrides: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name, entryMemberName: "greeter",
        members: [
          {
            assistantId: alphaId, memberName: "greeter",
            handoffTools: [{
              name: "to_squad",
              destinations: [{ kind: "squad", toSquadId, squadOverrides }],
            }],
          },
          { assistantId: betaId, memberName: "specialist" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    return json<any>(created).id as string;
  }

  async function admit(squadId: string): Promise<string> {
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    return json<any>(call).id as string;
  }

  const frozenOf = (callId: string) => db.db.select().from(callRuntimeSquadGraphs)
    .where(and(eq(callRuntimeSquadGraphs.orgId, orgId), eq(callRuntimeSquadGraphs.callId, callId)));

  describe.sequential("what admission freezes", () => {
    it("freezes the admitted Squad and every Squad statically reachable from it", async () => {
      const target = await plainSquad("Reach Target");
      const source = await squadReaching("Reach Source", target);
      const callId = await admit(source);

      const frozen = await frozenOf(callId);
      expect(frozen.map((row) => row.squadId).sort()).toEqual([source, target].sort());
      expect(frozen.find((row) => row.squadId === source)!.origin).toBe("admitted");
      expect(frozen.find((row) => row.squadId === target)!.origin).toBe("reachable");
    });

    it("records the coherence token each Squad was frozen at", async () => {
      const target = await plainSquad("Token Target");
      const source = await squadReaching("Token Source", target);
      const callId = await admit(source);

      for (const row of await frozenOf(callId)) {
        const [live] = await db.db.select({ revision: squads.revision })
          .from(squads).where(eq(squads.id, row.squadId)).limit(1);
        expect(row.squadRevision).toBe(live!.revision);
      }
    });

    it("stores resolution INPUTS, never a resolved effective member", async () => {
      /**
       * Structural, not behavioural. The row must carry the LAYERS -- each member's base version
       * identity and its own overrides, plus the Squad-wide layer -- and must not carry anything
       * resembling a materialised effective configuration. Freezing an interpretation would make
       * every future precedence correction a historical-compatibility problem.
       */
      const target = await plainSquad("Inputs Target");
      const source = await squadReaching("Inputs Source", target);
      const callId = await admit(source);

      const [row] = await frozenOf(callId);
      expect(row!.members.length).toBeGreaterThan(0);
      expect(row!.members[0]).toHaveProperty("assistantVersionId");
      expect(row!).toHaveProperty("membersOverrides");
      const serialised = JSON.stringify(row);
      for (const forbidden of ["effectiveConfig", "effectiveMember", "resolvedConfig", "effectiveSnapshot"]) {
        expect(serialised).not.toContain(forbidden);
      }
    });

    it("freezes nothing at all for a Call with no Squad", async () => {
      const call = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, assistantId: alphaId },
      });
      expect(call.statusCode).toBe(201);
      expect(await frozenOf(json<any>(call).id)).toHaveLength(0);
    });
  });

  describe.sequential("atomicity", () => {
    it("leaves NO partial universe, and no usable Call, when a reachable Squad cannot be frozen", async () => {
      /**
       * A REAL admission failure through the production path, not an injected one.
       *
       * The source Squad is admissible on its own; the Squad it can reach is deleted first. The
       * closure therefore captures the source, then fails on the destination -- after the first
       * node would already have been inserted.
       *
       * The invariant is not merely "the universe table is empty". Admission and the complete
       * universe commit together or neither becomes usable: a Call left dispatchable with a
       * resolution but no universe would have been admitted into a state the runtime now refuses
       * to execute. So the Call row and its runtime resolution are asserted absent too.
       */
      const target = await plainSquad("Atomic Target");
      const source = await squadReaching("Atomic Source", target);

      const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${target}`, headers: { cookie } });
      const deleted = await inject({
        method: "DELETE", url: `/dashboard/v1/squads/${target}`,
        headers: { cookie, "if-match": before.headers.etag as string },
      });
      expect(deleted.statusCode).toBeLessThan(300);

      const callsBefore = await db.db.select({ id: calls.id }).from(calls).where(eq(calls.orgId, orgId));

      const attempt = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, squadId: source },
      });
      // Refused, rather than admitted against a universe missing a Squad it can reach.
      expect(attempt.statusCode).toBeGreaterThanOrEqual(400);

      const callsAfter = await db.db.select({ id: calls.id }).from(calls).where(eq(calls.orgId, orgId));
      // No Call came into existence, so there is no resolution and no partial universe either.
      expect(callsAfter.map((row) => row.id).sort()).toEqual(callsBefore.map((row) => row.id).sort());

      const orphaned = await db.db.select().from(callRuntimeSquadGraphs)
        .where(and(eq(callRuntimeSquadGraphs.orgId, orgId), eq(callRuntimeSquadGraphs.squadId, source)));
      const liveCallIds = new Set(callsAfter.map((row) => row.id));
      // Every frozen row that exists still belongs to a Call that exists.
      expect(orphaned.every((row) => liveCallIds.has(row.callId))).toBe(true);
    });
  });

  describe.sequential("runtime resolves from frozen state alone", () => {
    it("ignores an edit to a reachable Squad made after admission", async () => {
      const target = await plainSquad("Edit Target");
      const source = await squadReaching("Edit Source", target);
      const callId = await admit(source);

      const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${target}`, headers: { cookie } });
      const edited = await inject({
        method: "PUT", url: `/dashboard/v1/squads/${target}/composition`,
        headers: { cookie, "if-match": before.headers.etag as string },
        payload: { members: [{ assistantId: alphaId, memberName: "renamed-after-admission" }] },
      });
      expect(edited.statusCode).toBeLessThan(300);

      const graph = await resolver.resolveFrozenSquad(orgId, callId, target);
      expect(graph.members.map((member) => member.memberName).sort()).toEqual(["greeter", "specialist"]);
    });

    it("still resolves a reachable Squad whose members were removed after admission", async () => {
      const target = await plainSquad("Delete Target");
      const source = await squadReaching("Delete Source", target);
      const callId = await admit(source);

      const before = await inject({ method: "GET", url: `/dashboard/v1/squads/${target}`, headers: { cookie } });
      await inject({
        method: "PUT", url: `/dashboard/v1/squads/${target}/composition`,
        headers: { cookie, "if-match": before.headers.etag as string },
        payload: { members: [{ assistantId: alphaId, memberName: "sole-survivor" }] },
      });

      const graph = await resolver.resolveFrozenSquad(orgId, callId, target);
      expect(graph.members.map((member) => member.memberName)).toContain("specialist");
    });

    it("refuses a Squad outside this Call's universe, rather than reading it live", async () => {
      const target = await plainSquad("Stranger Target");
      const source = await squadReaching("Stranger Source", target);
      const stranger = await plainSquad("Perfectly Valid Stranger");
      const callId = await admit(source);

      // The stranger Squad is live, valid and readable -- which is exactly what makes a live
      // fallback tempting. It is simply not part of what this Call was admitted against.
      await expect(resolver.resolveFrozenSquad(orgId, callId, stranger))
        .rejects.toMatchObject({ code: "CALL_FROZEN_SQUAD_MISSING" });
    });

    it("never serves one Call's frozen universe to another Call", async () => {
      const target = await plainSquad("Isolation Target");
      const source = await squadReaching("Isolation Source", target);
      const mine = await admit(source);
      const other = await admit(await plainSquad("Isolation Other"));

      expect((await frozenOf(mine)).map((row) => row.squadId).sort()).toEqual([source, target].sort());
      await expect(resolver.resolveFrozenSquad(orgId, other, target))
        .rejects.toMatchObject({ code: "CALL_FROZEN_SQUAD_MISSING" });
    });
  });

  describe.sequential("arrival configuration stays EDGE state", () => {
    it("keeps two incoming edges distinct while each Call has ONE frozen node for the target", async () => {
      /**
       * The topology discriminator. Two destinations can reach the same Squad with different
       * arrival overrides, so a (call_id, squad_id) node cannot represent them and must not try.
       * A future "optimisation" denormalising arrival state onto the target node would either
       * lose one edge or duplicate the node; both are caught here.
       */
      const target = await plainSquad("Shared Target");
      const fromA = await squadReaching("Edge A", target, { voice: { voiceId: "from-a" } });
      const fromC = await squadReaching("Edge C", target, { voice: { voiceId: "from-c" } });

      const callA = await admit(fromA);
      const callC = await admit(fromC);

      expect((await frozenOf(callA)).filter((row) => row.squadId === target)).toHaveLength(1);
      expect((await frozenOf(callC)).filter((row) => row.squadId === target)).toHaveLength(1);

      const edgeOverride = async (callId: string, sourceSquadId: string) => {
        const [node] = (await frozenOf(callId)).filter((row) => row.squadId === sourceSquadId);
        return node!.members
          .flatMap((member) => (member.handoffTools ?? []) as Array<{ destinations: Array<Record<string, any>> }>)
          .flatMap((tool) => tool.destinations)
          .find((entry) => entry.kind === "squad")?.squadOverrides;
      };
      expect(await edgeOverride(callA, fromA)).toEqual({ voice: { voiceId: "from-a" } });
      expect(await edgeOverride(callC, fromC)).toEqual({ voice: { voiceId: "from-c" } });
    });

    it("carries both destination override columns through the freeze, discriminated by kind", async () => {
      /**
       * PostgreSQL physically permits both `assistant_overrides` and `squad_overrides` on one
       * destination row, so the KIND is the safety boundary for any consumer. Written straight to
       * the live row -- the API would not produce this pairing -- then asserted through the frozen
       * representation, which is where the runtime actually reads it.
       */
      const target = await plainSquad("Dirty Target");
      const source = await squadReaching("Dirty Source", target, { voice: { voiceId: "the-squad-surface" } });
      await db.db.update(squadHandoffDestinations)
        .set({ assistantOverrides: { voice: { voiceId: "the-assistant-surface" } } })
        .where(and(
          eq(squadHandoffDestinations.orgId, orgId),
          eq(squadHandoffDestinations.destinationKind, "squad"),
          eq(squadHandoffDestinations.toSquadId, target),
        ));

      const callId = await admit(source);
      const [node] = (await frozenOf(callId)).filter((row) => row.squadId === source);
      const destination = node!.members
        .flatMap((member) => (member.handoffTools ?? []) as Array<{ destinations: Array<Record<string, any>> }>)
        .flatMap((tool) => tool.destinations)
        .find((entry) => entry.kind === "squad")!;

      // The freeze records what was there, faithfully -- both columns survive.
      expect(destination.squadOverrides).toEqual({ voice: { voiceId: "the-squad-surface" } });
      expect(destination.assistantOverrides).toEqual({ voice: { voiceId: "the-assistant-surface" } });
      // And the discriminator that tells a consumer which surface is its own is preserved.
      expect(destination.kind).toBe("squad");
    });
  });
});
