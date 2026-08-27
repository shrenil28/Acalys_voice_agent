import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeResolutions, squadMembers } from "../../src/common/db/schema.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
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
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Source Squad"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

      const resolved = await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });
      // The target Squad's author already decided who answers.
      expect(resolved).toMatchObject({ memberName: "greeter", enteredSquad: true });
    });

    it("enters another Squad at a named member", async () => {
      const targetId = await twoMemberSquad("Named Entry Squad");
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Named Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

      expect(await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: "specialist",
        squadOverrides: {}, assistantOverrides: {},
      })).toMatchObject({ memberName: "specialist", enteredSquad: true });
    });

    it("routes from the entered Squad afterwards, not the one it left", async () => {
      const targetId = await twoMemberSquad("Onward Squad");
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Onward Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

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
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Policy Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);
      const before = directory.policy();

      await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      });
      expect(directory.policy()).toEqual(before);
    });

    it("treats a Squad that will not resolve as a failed handoff", async () => {
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Dangling Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

      // Reaching outside the admitted graph means reaching something nobody validated at
      // admission. The assistant should be able to say so and carry on.
      expect(await directory.resolveTarget({
        kind: "squad", squadId: "sqd_does_not_exist", entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).toBeNull();
    });

    it("runs an inline Squad written on the destination", async () => {
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Inline Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

      const resolved = await directory.resolveTarget({
        kind: "transient-squad",
        squad: { members: [{ memberName: "overflow", assistant: inlineAssistant("Overflow") }] },
        entryMemberName: null, squadOverrides: {}, assistantOverrides: {},
      });
      expect(resolved).toMatchObject({ memberName: "overflow", enteredSquad: true });
      expect(resolved!.snapshot.model.systemPrompt).toBe("Overflow prompt");
    });

    it("refuses an inline Squad that would not pass validation as a real one", async () => {
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Bad Inline Source"), "web");
      const directory = new RuntimeGraphDirectory(graph, orgId, resolver);

      for (const squad of [
        { members: [] },
        { members: [{ memberName: "a", assistant: { nonsense: true } }] },
        // Two members under one name make the entry selector ambiguous.
        { members: [
          { memberName: "dupe", assistant: inlineAssistant("A") },
          { memberName: "dupe", assistant: inlineAssistant("B") },
        ] },
      ]) {
        expect(await directory.resolveTarget({
          kind: "transient-squad", squad: squad as Record<string, unknown>,
          entryMemberName: null, squadOverrides: {}, assistantOverrides: {},
        }), JSON.stringify(squad)).toBeNull();
      }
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
      const sourceId = await twoMemberSquad("Nesting Source");
      const graph = await resolver.resolveSavedSquad(orgId, sourceId, "web");
      const directory = new RuntimeGraphDirectory(
        { ...graph, policy: { maxSquadNestingDepth: 2 } },
        orgId,
        resolver,
      );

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
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Inline Nesting"), "web");
      const directory = new RuntimeGraphDirectory(
        { ...graph, policy: { maxSquadNestingDepth: 1 } },
        orgId,
        resolver,
      );
      const inline = {
        kind: "transient-squad" as const,
        squad: { members: [{ memberName: "overflow", assistant: inlineAssistant("Overflow") }] },
        entryMemberName: null, squadOverrides: {}, assistantOverrides: {},
      };

      expect(await directory.resolveTarget(inline)).not.toBeNull();
      expect(await directory.resolveTarget(inline)).toBeNull();
    });

    it("does not spend depth on a Squad that never resolved", async () => {
      // A refused entry must not count against the caller's remaining budget.
      const targetId = await twoMemberSquad("Budget Target");
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Budget Source"), "web");
      const directory = new RuntimeGraphDirectory(
        { ...graph, policy: { maxSquadNestingDepth: 1 } },
        orgId,
        resolver,
      );

      expect(await directory.resolveTarget({
        kind: "squad", squadId: "sqd_does_not_exist", entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).toBeNull();

      // The one legitimate entry is still available.
      expect(await directory.resolveTarget({
        kind: "squad", squadId: targetId, entryMemberName: null,
        squadOverrides: {}, assistantOverrides: {},
      })).not.toBeNull();
    });

    it("falls back to a bound rather than none when the policy is unusable", async () => {
      const targetId = await twoMemberSquad("Unbounded Target");
      const graph = await resolver.resolveSavedSquad(orgId, await twoMemberSquad("Unbounded Source"), "web");
      const directory = new RuntimeGraphDirectory(
        { ...graph, policy: { maxSquadNestingDepth: "no limit please" } },
        orgId,
        resolver,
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
