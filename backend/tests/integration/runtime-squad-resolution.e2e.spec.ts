import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { squadMembers } from "../../src/common/db/schema.js";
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

  it("does not resolve another organization's Squad", async () => {
    const squadId = await twoMemberSquad("Tenancy Squad");
    // Not "hidden but present" -- an org that does not own it cannot address it at all.
    await expect(resolver.resolveSavedSquad(foreignOrgId, squadId, "web")).rejects.toMatchObject({
      statusCode: 404,
    });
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
