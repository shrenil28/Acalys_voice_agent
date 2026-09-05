import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeResolutions, callRuntimeSquadGraphs, squadMembers } from "../../src/common/db/schema.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { deriveTransientSquadId } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Turning a stored Squad into the graph one Call executes.
 *
 * The rule this holds: resolution is ALL-OR-NOTHING. A Squad of three members where two
 * resolve is a different multi-agent system than the one configured, and running it means a
 * caller silently never reaching the specialist who went missing.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("runtime squad resolution", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let resolver: RuntimeSquadResolutionService;
  let cookie = "";
  let orgId = "";
  let foreignOrgId = "";
  let greeterId = "";
  let specialistId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function signup(email: string, organizationName: string) {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email, password: PASSWORD, organizationName },
    });
    expect(response.statusCode).toBe(201);
    return {
      cookie: sessionCookie(response.headers["set-cookie"]),
      orgId: json<any>(response).organization.id as string,
    };
  }

  async function publishedAssistant(name: string) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  async function createSquad(payload: Record<string, unknown>) {
    return inject({ method: "POST", url: "/dashboard/v1/squads", headers: { cookie }, payload });
  }

  /** A two-member Squad where the greeter can hand off to the specialist. */
  async function twoMemberSquad(name: string) {
    const created = await createSquad({
      name,
      entryMemberName: "greeter",
      members: [
        {
          assistantId: greeterId,
          memberName: "greeter",
          handoffTools: [{
            name: "handoff_to_specialist",
            destinations: [{ kind: "member", toMemberName: "specialist" }],
          }],
        },
        { assistantId: specialistId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);
    return json<any>(created).id as string;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    resolver = app.get(RuntimeSquadResolutionService);
    const owner = await signup("squad-runtime@example.com", "Squad Runtime Org");
    cookie = owner.cookie;
    orgId = owner.orgId;
    foreignOrgId = (await signup("squad-runtime-foreign@example.com", "Foreign Squad Org")).orgId;
    greeterId = await publishedAssistant("Greeter");
    specialistId = await publishedAssistant("Specialist");
  });

  afterAll(async () => {
    await app?.close();
  });

  it("resolves every member to the published version a Call will execute", async () => {
    const squadId = await twoMemberSquad("Resolvable Squad");
    const graph = await resolver.resolveSavedSquad(orgId, squadId, "web");

    expect(graph.entryMemberName).toBe("greeter");
    expect(graph.members.map((member) => member.memberName)).toEqual(["greeter", "specialist"]);
    // A frozen version identity, not a live read: this is what makes a Call replayable.
    for (const member of graph.members) {
      expect(member.assistantVersionId).toBeTruthy();
      expect(member.snapshot.name).toBeTruthy();
    }
  });

  it("carries the operator's handoff policy into the graph", async () => {
    const squadId = await twoMemberSquad("Policy Squad");
    const graph = await resolver.resolveSavedSquad(orgId, squadId, "web");
    expect(graph.policy).toMatchObject({ maxHandoffsPerCall: 25, onLimitReached: "refuse" });
  });

  it("freezes the explicitly selected entry rather than assuming members[0]", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Explicit non-first entry",
        entryMemberName: "specialist",
        members: [
          { assistantId: greeterId, memberName: "greeter" },
          { assistantId: specialistId, memberName: "specialist" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId: json<any>(created).id },
    });
    expect(call.statusCode).toBe(201);
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, json<any>(call).id)).limit(1);
    expect(resolution!.squadMembers.map((member) => member.memberName)).toEqual(["greeter", "specialist"]);
    expect(resolution!.squadEntryMemberName).toBe("specialist");
  });

  it("does not resolve another organization's Squad", async () => {
    const squadId = await twoMemberSquad("Tenancy Squad");
    const capture = async (id: string) => {
      try {
        await resolver.resolveSavedSquad(foreignOrgId, id, "web");
      } catch (error) {
        return error;
      }
      throw new Error("Expected Squad resolution to fail.");
    };
    const foreign = await capture(squadId);
    const missing = await capture("sqd_never_existed");
    expect(foreign).toMatchObject({ statusCode: 404 });
    expect(foreign).toEqual(missing);
  });

  /**
   * The database enforces this at write time. What it cannot catch is a member removed by a
   * LATER edit, leaving a handoff pointing at nobody. Finding that at admission costs a Call
   * that never starts; finding it at runtime costs a caller who asked for billing and was
   * told nothing.
   */
  it("refuses the whole Squad when a handoff names a member that is gone", async () => {
    const squadId = await twoMemberSquad("Broken Squad");
    await db.db.delete(squadMembers).where(and(
      eq(squadMembers.orgId, orgId),
      eq(squadMembers.squadId, squadId),
      eq(squadMembers.memberName, "specialist"),
    ));

    await expect(resolver.resolveSavedSquad(orgId, squadId, "web")).rejects.toMatchObject({
      code: "SQUAD_HANDOFF_TARGET_MISSING",
    });
  });

  it("refuses a Squad whose entry member no longer exists", async () => {
    const squadId = await twoMemberSquad("Entryless Squad");
    await db.db.delete(squadMembers).where(and(
      eq(squadMembers.orgId, orgId),
      eq(squadMembers.squadId, squadId),
      eq(squadMembers.memberName, "greeter"),
    ));

    await expect(resolver.resolveSavedSquad(orgId, squadId, "web")).rejects.toMatchObject({
      code: "SQUAD_ENTRY_MEMBER_MISSING",
    });
  });

  /**
   * A Squad Call must freeze its WHOLE graph, not just the member that answers first.
   * Without that, the members a Call actually used stop being recoverable the moment somebody
   * edits the Squad -- and a historical Call can no longer be explained.
   */
  it("records every admitted member on the Call's runtime resolution", async () => {
    const squadId = await twoMemberSquad("Frozen Squad");
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    const callId = json<any>(call).id as string;

    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);

    expect(resolution?.squadId).toBe(squadId);
    expect(resolution?.squadEntryMemberName).toBe("greeter");
    expect(resolution?.squadMembers).toHaveLength(2);
    for (const member of resolution!.squadMembers) {
      expect(member.assistantVersionId).toBeTruthy();
    }
  });

  it("keeps that record intact when the Squad is edited afterwards", async () => {
    const squadId = await twoMemberSquad("Edited Squad");
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    const callId = json<any>(call).id as string;

    // Remove a member the Call was admitted with. The Call's history must not change.
    await db.db.delete(squadMembers).where(and(
      eq(squadMembers.orgId, orgId),
      eq(squadMembers.squadId, squadId),
      eq(squadMembers.memberName, "specialist"),
    ));

    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);
    expect(resolution?.squadMembers.map((member) => member.memberName)).toEqual(["greeter", "specialist"]);
  });

  it("leaves an Assistant Call's resolution free of Squad identity", async () => {
    // The shape constraint refuses a half-populated Squad resolution, so this proves the
    // Assistant path stays on the other side of it.
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: greeterId },
    });
    expect(call.statusCode).toBe(201);
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, json<any>(call).id)))
      .limit(1);
    expect(resolution?.squadId).toBeNull();
    expect(resolution?.squadMembers).toEqual([]);
  });

  /**
   * What a live Call executes is the graph it was ADMITTED with, not the Squad as it stands
   * now. An Assistant republished mid-call must not change who the caller is already talking
   * to -- and re-resolving from current state is exactly how that would happen.
   */
  it("rebuilds the admitted graph rather than the Squad's current state", async () => {
    const squadId = await twoMemberSquad("Admitted Squad");
    const graph = await resolver.resolveSavedSquad(orgId, squadId, "web");
    const admitted = {
      squadId,
      entryMemberName: graph.entryMemberName,
      members: graph.members.map((member) => ({
        memberName: member.memberName,
        assistantId: member.assistantId,
        assistantVersionId: member.assistantVersionId,
      })),
    };

    // Publish the specialist again. The Squad now points at a newer version.
    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${specialistId}`, headers: { cookie },
    });
    const republished = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${specialistId}/publish`,
      headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
    });
    expect([200, 409]).toContain(republished.statusCode);

    const rebuilt = await resolver.resolveAdmittedSquad(orgId, admitted);
    const specialist = rebuilt.members.find((member) => member.memberName === "specialist");
    const admittedSpecialist = admitted.members.find((member) => member.memberName === "specialist");
    expect(specialist!.assistantVersionId).toBe(admittedSpecialist!.assistantVersionId);
  });

  /**
   * Routing is part of what a Call agreed to.
   *
   * Adding a destination to a member mid-conversation would let a caller be sent somewhere
   * this Call never consented to, so the topology is frozen alongside the versions. Only the
   * operator's own settings -- Squad-wide overrides, the handoff policy -- are read live.
   */
  it("routes from the topology frozen at admission, not the Squad's current wiring", async () => {
    const squadId = await twoMemberSquad("Rewired Squad");
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    const callId = json<any>(call).id as string;

    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);

    // The frozen record already carries the wiring.
    const greeter = resolution!.squadMembers.find((member) => member.memberName === "greeter");
    expect(greeter?.handoffTools).toHaveLength(1);

    // Rewire the live Squad: the greeter loses its handoff entirely.
    const current = await inject({ method: "GET", url: `/dashboard/v1/squads/${squadId}`, headers: { cookie } });
    const rewired = await inject({
      method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: {
        entryMemberName: "greeter",
        members: [
          { assistantId: greeterId, memberName: "greeter" },
          { assistantId: specialistId, memberName: "specialist" },
        ],
      },
    });
    expect(rewired.statusCode).toBe(200);

    const graph = await resolver.resolveAdmittedSquad(orgId, {
      squadId,
      entryMemberName: resolution!.squadEntryMemberName!,
      overrides: resolution!.squadOverrides,
      policy: resolution!.squadPolicy,
      members: resolution!.squadMembers,
    });
    // The running Call still knows how to reach the specialist.
    const runningGreeter = graph.members.find((member) => member.memberName === "greeter");
    expect(runningGreeter!.handoffTools.map((tool) => tool.name)).toEqual(["handoff_to_specialist"]);

    // While a NEW Call correctly gets the rewired Squad, with no handoff at all.
    const fresh = await resolver.resolveSavedSquad(orgId, squadId, "web");
    expect(fresh.members.find((member) => member.memberName === "greeter")!.handoffTools).toEqual([]);
  });

  it("rebuilds only from frozen execution configuration after the live Squad changes and is deleted", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Fully frozen Squad",
        overrides: { "tools:append": [{ type: "endCall", name: "Frozen", description: "", enabled: true, functionName: "frozen_tool" }] },
        handoffPolicy: { maxHandoffsPerCall: 2 },
        members: [
          { assistantId: greeterId, memberName: "greeter", assistantOverrides: { generation: "frozen" } },
          { assistantId: specialistId, memberName: "specialist" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const squadId = json<any>(created).id as string;
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, json<any>(call).id)).limit(1);
    expect(resolution).toBeDefined();

    const replaced = await inject({
      method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { members: [{ assistantId: specialistId, memberName: "replacement" }] },
    });
    expect(replaced.statusCode).toBe(200);
    const removed = await inject({
      method: "DELETE", url: `/dashboard/v1/squads/${squadId}`,
      headers: { cookie, "if-match": replaced.headers.etag as string },
    });
    expect(removed.statusCode).toBe(204);

    const graph = await resolver.resolveAdmittedSquad(orgId, {
      squadId,
      entryMemberName: resolution!.squadEntryMemberName!,
      overrides: resolution!.squadOverrides,
      policy: resolution!.squadPolicy,
      members: resolution!.squadMembers,
    });
    expect(graph.entryMemberName).toBe("greeter");
    expect(graph.policy.maxHandoffsPerCall).toBe(2);
    expect(graph.overrides).toHaveProperty("tools:append");
    expect(graph.members.map((member) => member.memberName)).toEqual(["greeter", "specialist"]);
    expect(graph.members[0]!.assistantOverrides).toEqual({ generation: "frozen" });
  });

  it("refuses rather than upgrading when an admitted version has gone", async () => {
    // Substituting the current version would run something this Call never agreed to.
    const squadId = await twoMemberSquad("Vanished Version Squad");
    const graph = await resolver.resolveSavedSquad(orgId, squadId, "web");

    await expect(resolver.resolveAdmittedSquad(orgId, {
      squadId,
      entryMemberName: graph.entryMemberName,
      members: graph.members.map((member) => ({
        memberName: member.memberName,
        assistantId: member.assistantId,
        assistantVersionId: member.memberName === "specialist" ? "astv_gone" : member.assistantVersionId,
      })),
    })).rejects.toMatchObject({ code: "SQUAD_ADMITTED_VERSION_MISSING" });
  });

  describe("destinations that reach outside the admitted Squad", () => {

    /**
     * A source Squad that can genuinely reach the target, and a Call admitted against it.
     *
     * Round C.4 made runtime Squad entry read the Call's FROZEN universe, so entering a Squad now
     * requires two things these tests previously did without: a Call, and a stored `squad`-kind
     * destination for admission's closure to have walked.
     *
     * The second is the important one. These tests used to synthesise a `squad` target that the
     * source Squad's composition did not contain -- a route production cannot produce for a saved
     * Squad, since a saved-Squad destination only exists by being stored. Giving the source a real
     * destination is what makes the fixture describe something admission would actually freeze,
     * rather than weakening the runtime invariant to keep a synthetic route working.
     */
    async function admittedCallReaching(
      label: string,
      targetSquadId: string,
      policy?: Record<string, unknown>,
    ) {
      const created = await createSquad({
        name: `${label} Source`,
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId,
            memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_squad",
              destinations: [{ kind: "squad", toSquadId: targetSquadId }],
            }],
          },
          { assistantId: specialistId, memberName: "specialist" },
        ],
      });
      expect(created.statusCode).toBe(201);
      const sourceSquadId = json<any>(created).id as string;

      const call = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, squadId: sourceSquadId },
      });
      expect(call.statusCode).toBe(201);
      const callId = json<any>(call).id as string;

      // Non-vacuity: admission must genuinely have frozen BOTH Squads, or every assertion below
      // would be testing the error path rather than the frozen path.
      const frozen = await db.db.select().from(callRuntimeSquadGraphs)
        .where(eq(callRuntimeSquadGraphs.callId, callId));
      expect(frozen.map((row) => row.squadId).sort())
        .toEqual([sourceSquadId, targetSquadId].sort());

      const frozenGraph = await resolver.resolveFrozenSquad(orgId, callId, sourceSquadId);
      const graph = policy ? { ...frozenGraph, policy } : frozenGraph;
      const directory = new RuntimeGraphDirectory(
        graph, orgId, resolver, undefined,
        { callId, messages: () => [] },
      );
      return { directory, callId, sourceSquadId };
    }


    /**
     * A Call admitted through a source Squad whose destination carries an INLINE Squad.
     *
     * Since C.4D 3B.1 an inline definition is frozen at admission like any other node, so a test
     * that builds a directory without going through admission is testing a path that no longer
     * exists.
     */
    async function admittedCallReachingInline(
      label: string,
      transientSquad: Record<string, unknown>,
    ) {
      const created = await createSquad({
        name: `${label} Inline Source`,
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId,
            memberName: "greeter",
            handoffTools: [{
              name: "handoff_inline",
              destinations: [{ kind: "transient-squad", squad: transientSquad }],
            }],
          },
        ],
      });
      expect(created.statusCode).toBe(201);
      const sourceSquadId = json<any>(created).id as string;

      const call = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, squadId: sourceSquadId },
      });
      if (call.statusCode !== 201) return { directory: null, callId: null, sourceSquadId, status: call.statusCode };
      const callId = json<any>(call).id as string;

      const frozenGraph = await resolver.resolveFrozenSquad(orgId, callId, sourceSquadId);
      const directory = new RuntimeGraphDirectory(
        frozenGraph, orgId, resolver, undefined, { callId, messages: () => [] },
      );
      return { directory, callId, sourceSquadId, status: call.statusCode };
    }

    /** A minimal inline Assistant that passes the same validation a published one did. */
    const inlineAssistant = (name: string) => ({
      schemaVersion: 2, name, reusableTools: [], tools: [], files: [],
      transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
      model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: `${name} prompt`, firstMessage: "", firstMessageMode: "user-speaks-first" },
      voice: { provider: "openai", voiceId: "v", name: "V" },
      analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
      advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
    });

    it("enters another Squad at its own entry member when none is named", async () => {
      const targetId = await twoMemberSquad("Target Squad");
      const { directory } = await admittedCallReaching("Target", targetId);

      const resolved = await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });
      // The target Squad's author already decided who answers.
      expect(resolved).toMatchObject({ memberName: "greeter", enteredSquad: true });
    });

    it("enters another Squad at a named member", async () => {
      const targetId = await twoMemberSquad("Named Entry Squad");
      const { directory } = await admittedCallReaching("Named", targetId);

      expect(await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: "specialist",
        squadOverrides: {}, assistantOverrides: {},
      })).toMatchObject({ memberName: "specialist", enteredSquad: true });
    });

    it("routes from the entered Squad afterwards, not the one it left", async () => {
      const targetId = await twoMemberSquad("Onward Squad");
      const { directory } = await admittedCallReaching("Onward", targetId);

      await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });
      // The greeter of the ENTERED Squad is now who the caller is with.
      expect(directory.handoffToolsFor("greeter").map((tool) => tool.name)).toEqual(["handoff_to_specialist"]);
    });

    it("keeps the admitted Squad's policy after entering another one", async () => {
      // Otherwise a Squad entered mid-call could raise a ceiling the operator set on the call.
      const targetId = await twoMemberSquad("Policy Target");
      const { directory } = await admittedCallReaching("Policy", targetId);
      const before = directory.policy();

      await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });
      expect(directory.policy()).toEqual(before);
    });

    it("refuses a Squad absent from the Call's frozen universe, rather than reading it live", async () => {
      /**
       * The contract CHANGED in Round C.4, and this test changed with it deliberately.
       *
       * It previously asserted `null` -- an ordinary failed handoff -- because the runtime
       * resolved Squads from live storage and a missing one simply did not load. Now every Squad
       * a Call may enter is frozen at admission, so a Squad with no frozen node is not a
       * routing miss: it is a Call whose configuration universe does not describe where it is
       * being sent. Answering `null` would make that indistinguishable from a destination that
       * legitimately declined, and answering from live storage is the behaviour this round
       * removed outright.
       *
       * Note this test was previously passing for the wrong reason as well: with the directory
       * built without a Call identity, EVERY squad target returned null, resolvable or not.
       */
      const targetId = await twoMemberSquad("Dangling Target");
      const { directory } = await admittedCallReaching("Dangling", targetId);

      await expect(directory.resolveTarget({
        kind: "squad", squadId: "sqd_never_frozen_for_this_call", entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).rejects.toMatchObject({ code: "CALL_FROZEN_SQUAD_MISSING" });
    });

    it("runs an inline Squad frozen on the destination at admission", async () => {
      const inline = { members: [{ memberName: "overflow", assistant: inlineAssistant("Overflow") }] };
      const { directory, callId } = await admittedCallReachingInline("Inline", inline);
      expect(directory).not.toBeNull();

      // Non-vacuity: admission must genuinely have frozen the inline definition as its own node,
      // or the resolution below would be exercising the failure path.
      const frozen = await db.db.select().from(callRuntimeSquadGraphs)
        .where(eq(callRuntimeSquadGraphs.callId, callId!));
      const transientRow = frozen.find((row) => row.origin === "transient");
      expect(transientRow).toBeDefined();
      // The two sides must agree on the key, or the runtime silently finds nothing. Admission
      // digests the definition it stored; the runtime digests the one on the destination.
      expect(transientRow!.transientDigest).toBe(deriveTransientSquadId(inline));


      const resolved = await directory!.resolveTarget({
        kind: "transient-squad", squad: inline,
        entryMemberName: null, squadOverrides: {}, assistantOverrides: {},
      });
      expect(resolved).toMatchObject({ memberName: "overflow", enteredSquad: true });
      expect(resolved!.snapshot.model.systemPrompt).toBe("Overflow prompt");
    });

    it("refuses an inline Squad that would not pass validation, at ADMISSION", async () => {
      /**
       * The assertion moved with the architecture. It used to prove the runtime declined to
       * resolve a bad inline definition; the runtime no longer resolves inline definitions at
       * all, so asserting `null` there would pass for every input, valid or not -- the same
       * false green this file already records once for frozen Squads.
       *
       * The refusal now happens where the parsing does, and both halves are proven: admission
       * fails, and no transient node is left behind.
       */
      for (const squad of [
        { members: [] },
        { members: [{ memberName: "a", assistant: { nonsense: true } }] },
        { members: [
          { memberName: "dupe", assistant: inlineAssistant("A") },
          { memberName: "dupe", assistant: inlineAssistant("B") },
        ] },
      ]) {
        const { status, callId } = await admittedCallReachingInline(
          `Bad ${Math.random().toString(36).slice(2, 8)}`, squad as Record<string, unknown>,
        );
        expect(status, JSON.stringify(squad)).not.toBe(201);
        expect(callId).toBeNull();
      }

      // The positive control, in the same place: a broken helper that rejected everything would
      // otherwise make the refusals above look correct.
      const good = await admittedCallReachingInline("Good Control", {
        members: [{ memberName: "ok", assistant: inlineAssistant("Ok") }],
      });
      expect(good.status).toBe(201);
    });


    /**
     * The nesting bound has to hold whatever route reached the Squad.
     *
     * The handoff planner checks depth for `squad` and `transient-squad` targets, but a
     * DYNAMIC target carries no nesting implication -- only the routing server's answer turns
     * it into a Squad entry, which the planner never sees. Without a check here as well, a
     * routing server could descend forever by answering with a Squad every time.
     */
    it("stops descending once the admitted Squad's nesting limit is reached", async () => {
      const targetId = await twoMemberSquad("Nesting Target");
      const { directory } = await admittedCallReaching("Nesting", targetId, { maxSquadNestingDepth: 2 });

      const enter = () => directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });

      expect(await enter()).not.toBeNull();
      expect(await enter()).not.toBeNull();
      // Third entry is one level too deep.
      expect(await enter()).toBeNull();
    });

    it("applies the same bound to inline Squads", async () => {
      // Goes through admission like every other inline definition now does: the bound is a
      // runtime traversal limit, but the node it refuses to enter must genuinely exist, or the
      // test would pass on a missing node rather than on the limit.
      const definition = { members: [{ memberName: "overflow", assistant: inlineAssistant("Overflow") }] };
      const { directory, callId } = await admittedCallReachingInline("Inline Nesting", definition);
      expect(directory).not.toBeNull();
      const frozen = await db.db.select().from(callRuntimeSquadGraphs)
        .where(eq(callRuntimeSquadGraphs.callId, callId!));
      expect(frozen.some((row) => row.origin === "transient")).toBe(true);

      const bounded = new RuntimeGraphDirectory(
        { ...(await resolver.resolveFrozenSquad(orgId, callId!, frozen.find((r) => r.origin !== "transient")!.squadId!)), policy: { maxSquadNestingDepth: 1 } },
        orgId, resolver, undefined, { callId: callId!, messages: () => [] },
      );
      const inline = {
        kind: "transient-squad" as const, squad: definition,
        entryMemberName: null, squadOverrides: {}, assistantOverrides: {},
      };

      expect(await bounded.resolveTarget(inline)).not.toBeNull();
      expect(await bounded.resolveTarget(inline)).toBeNull();
    });

    it("does not spend depth on a Squad that never resolved", async () => {
      // A refused entry must not count against the caller's remaining budget.
      const targetId = await twoMemberSquad("Budget Target");
      const { directory } = await admittedCallReaching("Budget", targetId, { maxSquadNestingDepth: 1 });

      // A Squad outside the frozen universe now RAISES rather than returning null (C.4), so the
      // refusal is caught here -- what this test is about is that it costs no depth either way.
      await expect(directory.resolveTarget({
        kind: "squad", squadId: "sqd_never_frozen_for_this_call", entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).rejects.toMatchObject({ code: "CALL_FROZEN_SQUAD_MISSING" });

      // The one legitimate entry is still available.
      expect(await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).not.toBeNull();
    });

    it("falls back to a bound rather than none when the policy is unusable", async () => {
      const targetId = await twoMemberSquad("Unbounded Target");
      const { directory } = await admittedCallReaching(
        "Unbounded", targetId, { maxSquadNestingDepth: "no limit please" },
      );

      for (let entered = 0; entered < 5; entered += 1) {
        expect(await directory.resolveTarget({
          kind: "squad", squadId: targetId, entryMemberName: null,
          squadOverrides: {}, assistantOverrides: {},
        })).not.toBeNull();
      }
      // "No ceiling" is the one reading that must never win.
      expect(await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).toBeNull();
    });

    it("still refuses a dynamic destination, which belongs behind the outbound client", async () => {
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Dynamic Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);
      expect(await directory.resolveTarget({
        kind: "dynamic", server: { url: "https://routing.example.com" },
        parameters: {}, assistantOverrides: {},
      })).toBeNull();
    });
  });

  it("gives a live session only the frozen graph to route from", async () => {
    const squadId = await twoMemberSquad("Directory Squad");
    const graph = await resolver.resolveSavedSquad(orgId, squadId, "web");
    const directory = new RuntimeGraphDirectory(graph);

    expect(directory.entryMemberName()).toBe("greeter");
    expect(directory.handoffToolsFor("greeter").map((tool) => tool.name)).toEqual(["handoff_to_specialist"]);
    expect(directory.handoffToolsFor("specialist")).toEqual([]);

    const resolved = await directory.resolveTarget({
      kind: "member", memberName: "specialist", assistantOverrides: {},
    });
    expect(resolved).toMatchObject({ memberName: "specialist", enteredSquad: false });

    // A member that is not in the admitted graph is a failed handoff, never a live lookup.
    expect(await directory.resolveTarget({
      kind: "member", memberName: "nobody", assistantOverrides: {},
    })).toBeNull();
  });
});
