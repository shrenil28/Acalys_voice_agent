import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callRuntimeSquadGraphs, calls, squadHandoffDestinations, squads,
} from "../../src/common/db/schema.js";
import { CallSquadUniverseService } from "../../src/modules/calls/call-squad-universe.service.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import { resolveEffectiveSquadMember } from "../../src/modules/runtime/effective-member/effective-member-resolver.js";
import { deriveEffectiveFullMessageHistoryPlan } from "../../src/modules/runtime/context-history/full-message-history-plan.js";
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
      expect(frozen.map((row) => row.squadId!).sort()).toEqual([source, target].sort());
      expect(frozen.find((row) => row.squadId === source)!.origin).toBe("admitted");
      expect(frozen.find((row) => row.squadId === target)!.origin).toBe("reachable");
    });

    it("records the coherence token each Squad was frozen at", async () => {
      const target = await plainSquad("Token Target");
      const source = await squadReaching("Token Source", target);
      const callId = await admit(source);

      for (const row of await frozenOf(callId)) {
        const [live] = await db.db.select({ revision: squads.revision })
          .from(squads).where(eq(squads.id, row.squadId!)).limit(1);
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

      expect((await frozenOf(mine)).map((row) => row.squadId!).sort()).toEqual([source, target].sort());
      await expect(resolver.resolveFrozenSquad(orgId, other, target))
        .rejects.toMatchObject({ code: "CALL_FROZEN_SQUAD_MISSING" });
    });
  });


  describe.sequential("admission coherence barriers", () => {
    /**
     * The revision protocol argued about, then executed.
     *
     * The application runs at READ COMMITTED, so "inside one transaction" is not "one snapshot".
     * Coherence rests on two things: every Squad in a closure is read `FOR SHARE`, and every
     * writer that can change a Squad's resolved graph takes the same row lock to bump
     * `squads.revision`. These two tests drive the two interleavings that matter, and both
     * mutate a COMPOSITION CHILD -- a member's `assistantOverrides.variableValues` -- rather than
     * a column on `squads`, because the child is what the parent lock is claimed to protect.
     *
     * Synchronised on authoritative database state, never on sleeps: the blocked case waits for
     * PostgreSQL itself to report a lock wait.
     */
    async function waitForBlockedWriter(timeoutMs = 10_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rows = await db.db.execute(
          `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database()
               AND cardinality(pg_blocking_pids(pid)) > 0` as never,
        );
        if (Number((rows as unknown as Array<{ blocked: number }>)[0]!.blocked) > 0) return;
      }
      throw new Error("the composition write never blocked on the admission lock");
    }

    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    }

    async function setMemberVariable(squadId: string, value: string) {
      const current = await inject({ method: "GET", url: `/dashboard/v1/squads/${squadId}`, headers: { cookie } });
      const response = await inject({
        method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
        headers: { cookie, "if-match": current.headers.etag as string },
        payload: {
          members: [
            {
              assistantId: alphaId, memberName: "greeter",
              assistantOverrides: { variableValues: { tier: value } },
            },
            { assistantId: betaId, memberName: "specialist" },
          ],
        },
      });
      expect(response.statusCode).toBeLessThan(300);
    }

    const capturedTier = (graph: { members: ReadonlyArray<{ memberName: string; assistantOverrides: Record<string, unknown> }> }) =>
      (graph.members.find((member) => member.memberName === "greeter")!
        .assistantOverrides as { variableValues?: { tier?: string } }).variableValues?.tier;

    it("captures the NEW coherent version when the writer commits before the lock", async () => {
      // The writer got there first. There is nothing incoherent about that -- what must never
      // happen is capturing the old one and calling the result current.
      const target = await plainSquad("Barrier Early");
      await setMemberVariable(target, "before-admission");
      await setMemberVariable(target, "after-admission");

      const captured = await db.db.transaction(async (tx) =>
        app.get(CallService).resolveSquadGraphTx(tx, orgId, target, "web"));

      expect(capturedTier(captured)).toBe("after-admission");
      const [live] = await db.db.select({ revision: squads.revision })
        .from(squads).where(eq(squads.id, target)).limit(1);
      expect(captured.revision).toBe(live!.revision);
    });

    it("BLOCKS a composition write while admission holds the Squad, and captures the pre-edit version", async () => {
      /**
       * The strong half. Admission locks the Squad; a legitimate composition writer -- which
       * takes the same row lock to bump the revision -- must wait, and the captured universe must
       * be the coherent pre-edit one rather than a parent revision paired with post-edit children.
       */
      const target = await plainSquad("Barrier Held");
      await setMemberVariable(target, "pre-edit");

      const captured = deferred();
      const release = deferred();
      let capturedGraph: Awaited<ReturnType<CallService["resolveSquadGraphTx"]>> | null = null;
      let recheckedRevision = -1;

      const admission = db.db.transaction(async (tx) => {
        const callService = app.get(CallService);
        capturedGraph = await callService.resolveSquadGraphTx(tx, orgId, target, "web");
        captured.resolve();
        await release.promise;
        const [live] = await tx.select({ revision: squads.revision })
          .from(squads).where(eq(squads.id, target)).limit(1);
        recheckedRevision = live!.revision;
      });

      await captured.promise;
      // Started, not awaited: it must block on the lock admission is holding.
      const writer = setMemberVariable(target, "post-edit");
      await waitForBlockedWriter();

      release.resolve();
      await admission;
      await writer;

      // Admission saw one coherent version, and its re-verification still matched.
      expect(capturedTier(capturedGraph!)).toBe("pre-edit");
      expect(recheckedRevision).toBe(capturedGraph!.revision);
      // The control plane moved on only after admission committed.
      const after = await db.db.transaction(async (tx) =>
        app.get(CallService).resolveSquadGraphTx(tx, orgId, target, "web"));
      expect(capturedTier(after)).toBe("post-edit");
      expect(after.revision).toBeGreaterThan(capturedGraph!.revision);
    });

    it("refuses to freeze a universe whose Squad changed mid-closure", async () => {
      /**
       * The residual window the lock cannot close: a writer that commits between an EARLY node's
       * capture and a later one's. No lock taken afterwards can undo it, which is why every
       * captured revision is re-verified before the write phase.
       */
      const target = await plainSquad("Incoherent Target");
      const source = await squadReaching("Incoherent Source", target);
      const callId = "call_incoherent_probe";

      await expect(db.db.transaction(async (tx) => {
        const callService = app.get(CallService);
        await app.get(CallSquadUniverseService).freezeTx(tx, {
          orgId, callId, admittedSquadId: source,
          loadSquad: async (squadId) => {
            const graph = await callService.resolveSquadGraphTx(tx, orgId, squadId, "web");
            // Report the SOURCE as a revision it no longer holds, which is exactly what a writer
            // committing between two captures would leave behind.
            return squadId === source ? { ...graph, revision: graph.revision + 99 } : graph;
          },
        });
      })).rejects.toMatchObject({ code: "SQUAD_UNIVERSE_INCOHERENT" });

      expect(await frozenOf(callId)).toHaveLength(0);
    });
  });


  describe.sequential("Round 4D.2's entered-Squad gap, closed", () => {
    /**
     * The acceptance criterion C.4 exists to satisfy.
     *
     * Round 4D.2 resolves a Call's history mode from the FINAL ACTIVE member's frozen
     * `fullMessageHistoryEnabled`. Before C.4 it failed closed whenever that member came from a
     * Squad entered mid-call, because only the admitted Squad was frozen.
     *
     * The two members deliberately DISAGREE -- entry `false`, destination `true`. With both the
     * same the test would pass whether it resolved the right member or fell back to the entry
     * one, which is the same vacuity that made an earlier 4D.2 fixture pass for the wrong reason.
     */
    async function historyAssistant(name: string, fullMessageHistoryEnabled: boolean): Promise<string> {
      const created = await inject({
        method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
      });
      expect(created.statusCode).toBe(201);
      const id = json<any>(created).id as string;
      const advanced = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${id}/advanced`,
        headers: { cookie, "if-match": created.headers.etag as string },
        payload: { fullMessageHistoryEnabled },
      });
      expect(advanced.statusCode).toBe(200);
      expect(json<any>(advanced).advanced.fullMessageHistoryEnabled).toBe(fullMessageHistoryEnabled);
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${id}/publish`,
        headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
      });
      expect(published.statusCode).toBe(200);
      return id;
    }

    it("resolves an entered Squad's member from frozen state, through the runtime directory", async () => {
      const entryAssistant = await historyAssistant("Gap Entry", false);
      const destinationAssistant = await historyAssistant("Gap Destination", true);

      const targetCreated = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Gap Target", entryMemberName: "specialist",
          members: [{ assistantId: destinationAssistant, memberName: "specialist" }],
        },
      });
      expect(targetCreated.statusCode).toBe(201);
      const target = json<any>(targetCreated).id as string;

      const sourceCreated = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Gap Source", entryMemberName: "greeter",
          members: [{
            assistantId: entryAssistant, memberName: "greeter",
            handoffTools: [{ name: "to_target", destinations: [{ kind: "squad", toSquadId: target }] }],
          }],
        },
      });
      expect(sourceCreated.statusCode).toBe(201);
      const source = json<any>(sourceCreated).id as string;

      const callId = await admit(source);

      // The control plane moves on AFTER admission, in both directions that could mislead.
      const targetBefore = await inject({ method: "GET", url: `/dashboard/v1/squads/${target}`, headers: { cookie } });
      const edited = await inject({
        method: "PUT", url: `/dashboard/v1/squads/${target}/composition`,
        headers: { cookie, "if-match": targetBefore.headers.etag as string },
        payload: { members: [{ assistantId: entryAssistant, memberName: "specialist" }] },
      });
      expect(edited.statusCode).toBeLessThan(300);

      /**
       * Resolved through the RUNTIME DIRECTORY, not a history-only shortcut. If the directory
       * could not enter the Squad, the artifact resolver would never get the chance to be right.
       */
      const frozenSource = await resolver.resolveFrozenSquad(orgId, callId, source);
      const directory = new RuntimeGraphDirectory(
        frozenSource, orgId, resolver, undefined, { callId, messages: () => [] },
      );
      const entered = await directory.resolveTarget({
        kind: "squad", squadId: target, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });

      expect(entered).toMatchObject({ memberName: "specialist", enteredSquad: true });
      // The member the Call was ADMITTED against, not the one the edit substituted.
      const plan = deriveEffectiveFullMessageHistoryPlan({
        assistantVersionId: entered!.assistantVersionId!,
        snapshot: entered!.snapshot,
      });
      expect(plan.fullMessageHistoryEnabled).toBe(true);
      expect(plan.evidence.source).toBe("admitted_assistant_version");
      // And it genuinely differs from the entry member, so a fallback would have answered false.
      expect(frozenSource.members[0]!.snapshot.advanced.fullMessageHistoryEnabled).toBe(false);
    });
  });

  describe.sequential("the frozen row holds inputs, and the resolver holds the interpretation", () => {
    it("reinterprets an UNCHANGED frozen row when the resolver's precedence changes", async () => {
      /**
       * The architectural proof, and the reason the storage shape was chosen.
       *
       * The same persisted bytes are read twice, with two different precedence rules, and must
       * produce two different effective answers. Nothing is re-frozen in between -- the row is
       * fetched once and reused -- so the only thing that changed is the interpretation.
       *
       * If the freeze had stored a materialised effective member, both reads would return the
       * same value and `6fe3f2c`'s precedence correction could never have reached an already
       * admitted Call.
       */
      const target = await plainSquad("Reinterpret Target");
      const created = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Reinterpret Source",
          entryMemberName: "greeter",
          // The dashboard surface spells the squad-wide layer `overrides`; the public /squad API
          // spells the same column `membersOverrides`.
          overrides: { voice: { voiceId: "from-the-global-tier" } },
          members: [
            {
              assistantId: alphaId, memberName: "greeter",
              assistantOverrides: { voice: { voiceId: "from-the-member-tier" } },
              handoffTools: [{ name: "to_target", destinations: [{ kind: "squad", toSquadId: target }] }],
            },
          ],
        },
      });
      expect(created.statusCode).toBe(201);
      const callId = await admit(json<any>(created).id as string);

      const [row] = (await frozenOf(callId)).filter((entry) => entry.squadId === json<any>(created).id);
      const bytes = JSON.stringify(row);
      const base = (await resolver.resolveFrozenSquad(orgId, callId, row!.squadId!)).members[0]!.snapshot;

      const layers = {
        base,
        memberOverrides: row!.members[0]!.assistantOverrides,
        squadMembersOverrides: row!.membersOverrides,
      };

      // Shipping rule: the squad-global tier wins.
      expect(resolveEffectiveSquadMember(layers).snapshot.voice.voiceId).toBe("from-the-global-tier");

      // The same inputs under the OTHER precedence -- applied by hand, exactly as the superseded
      // most-specific-wins resolver would have ordered them.
      const asMostSpecificWins = resolveEffectiveSquadMember({
        base,
        memberOverrides: row!.membersOverrides,
        squadMembersOverrides: row!.members[0]!.assistantOverrides,
      });
      expect(asMostSpecificWins.snapshot.voice.voiceId).toBe("from-the-member-tier");

      // Byte-for-byte unchanged: no re-freeze happened between the two interpretations.
      const [again] = (await frozenOf(callId)).filter((entry) => entry.squadId === row!.squadId);
      expect(JSON.stringify(again)).toBe(bytes);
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
