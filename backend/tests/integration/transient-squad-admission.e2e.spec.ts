import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeSquadGraphs } from "../../src/common/db/schema.js";
import {
  RuntimeSquadResolutionService, deriveTransientSquadId,
} from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * C.4D Task 3B.1 — an inline Squad is resolved at ADMISSION and read frozen at runtime.
 *
 * Before this, an inline definition was the one piece of runtime configuration still parsed and
 * resolved live at handoff time. C.4's rule is that the runtime resolves only from frozen state,
 * and everything an inline definition needs is knowable at admission -- including any saved
 * Assistant it references.
 *
 * The tenancy question is answered by SCOPING the lookup rather than refusing the feature:
 * another tenant's Assistant takes the same unresolvable path an absent one does.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

describe.sequential("transient Squad admission", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let resolver: RuntimeSquadResolutionService;
  let cookie: string;
  let orgId: string;
  let otherCookie: string;
  let greeterId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    resolver = app.get(RuntimeSquadResolutionService);

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "transient-admission@example.com", password: PASSWORD, organizationName: "Transient Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;

    const other = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "transient-other@example.com", password: PASSWORD, organizationName: "Other Org" },
    });
    expect(other.statusCode).toBe(201);
    otherCookie = sessionCookie(other.headers["set-cookie"]);

    greeterId = await publishedAssistant(cookie, "Greeter");
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  async function publishedAssistant(who: string, name: string, publish = true): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: who },
      payload: { name: `${name} ${Math.random().toString(36).slice(2, 7)}` },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    if (publish) {
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: who, "if-match": created.headers.etag as string }, payload: {},
      });
      expect(published.statusCode).toBe(200);
    }
    return assistant.id as string;
  }

  const inlineAssistant = (name: string) => ({
    schemaVersion: 2, name, reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: {
      provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: `${name} prompt`,
      firstMessage: "", firstMessageMode: "user-speaks-first",
    },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: {
      structuredDataSchema: "", summaryPrompt: "",
      successEvaluationPrompt: "", successEvaluationRubric: "Checklist",
    },
    advanced: {
      silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off",
      recordingEnabled: false, privacyMode: false,
    },
  });

  /** Admit a Call whose source Squad hands off to the given inline definition. */
  async function admit(label: string, transientSquad: Record<string, unknown>) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `${label} ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: "greeter",
        members: [{
          assistantId: greeterId, memberName: "greeter",
          handoffTools: [{ name: "go", destinations: [{ kind: "transient-squad", squad: transientSquad }] }],
        }],
      },
    });
    expect(created.statusCode).toBe(201);
    const squadId = json<any>(created).id as string;

    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    return { status: call.statusCode, callId: call.statusCode === 201 ? json<any>(call).id as string : null };
  }

  async function transientNodes(callId: string) {
    const rows = await db.db.select().from(callRuntimeSquadGraphs)
      .where(eq(callRuntimeSquadGraphs.callId, callId));
    return rows.filter((row) => row.origin === "transient");
  }

  it("freezes an inline member's saved Assistant as an exact published version", async () => {
    const memberAssistantId = await publishedAssistant(cookie, "Member");
    const { status, callId } = await admit("Saved Ref", {
      members: [{ memberName: "helper", assistantId: memberAssistantId }],
    });
    expect(status).toBe(201);

    const [node] = await transientNodes(callId!);
    expect(node).toBeDefined();
    const members = node!.members as Array<Record<string, unknown>>;
    // Provenance AND exact runtime identity, never the id alone: the id would have to be
    // resolved again later, and a republish in between would change a Call already in flight.
    expect(members[0]!.assistantId).toBe(memberAssistantId);
    expect(members[0]!.assistantVersionId).toEqual(expect.stringMatching(/^asstv_/));
    expect(members[0]!.transientAssistant).toBeNull();
  });

  it("makes a foreign-org Assistant indistinguishable from one that does not exist", async () => {
    // THE tenancy property. Scoping the lookup is what makes exposing `assistantId` safe; a
    // distinguishable failure would turn it into an existence oracle for another tenant.
    const foreign = await publishedAssistant(otherCookie, "Foreign");
    const foreignOutcome = await admit("Foreign", {
      members: [{ memberName: "helper", assistantId: foreign }],
    });
    const missingOutcome = await admit("Missing", {
      members: [{ memberName: "helper", assistantId: "asst_does_not_exist_at_all" }],
    });
    expect(foreignOutcome.status).toBe(missingOutcome.status);
    expect(foreignOutcome.status).not.toBe(201);
  });

  it("refuses an unpublished Assistant reference", async () => {
    const draft = await publishedAssistant(cookie, "Draft", false);
    const { status } = await admit("Unpublished", {
      members: [{ memberName: "helper", assistantId: draft }],
    });
    expect(status).not.toBe(201);
  });

  it("is unaffected by a republish after admission", async () => {
    const memberAssistantId = await publishedAssistant(cookie, "Republished");
    const { status, callId } = await admit("Republish", {
      members: [{ memberName: "helper", assistantId: memberAssistantId }],
    });
    expect(status).toBe(201);
    const [before] = await transientNodes(callId!);
    const frozenVersion = (before!.members as Array<Record<string, unknown>>)[0]!.assistantVersionId;

    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${memberAssistantId}`, headers: { cookie },
    });
    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${memberAssistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { recordingEnabled: true },
    });
    expect(advanced.statusCode).toBe(200);
    const republished = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${memberAssistantId}/publish`,
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    expect(republished.statusCode).toBe(200);

    // The Call keeps the version it was admitted with. Nothing re-reads.
    const [after] = await transientNodes(callId!);
    expect((after!.members as Array<Record<string, unknown>>)[0]!.assistantVersionId).toBe(frozenVersion);
  });

  it("freezes one coherent node when a definition is reached twice", async () => {
    // Deduplicated by digest, which is also what guarantees a saved Assistant it names cannot
    // resolve to two different versions inside one Call universe.
    const definition = { members: [{ memberName: "helper", assistant: inlineAssistant("Twice") }] };
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Twice ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: "greeter",
        members: [{
          assistantId: greeterId, memberName: "greeter",
          handoffTools: [
            { name: "go_a", destinations: [{ kind: "transient-squad", squad: definition }] },
            { name: "go_b", destinations: [{ kind: "transient-squad", squad: definition }] },
          ],
        }],
      },
    });
    expect(created.statusCode).toBe(201);
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId: json<any>(created).id },
    });
    expect(call.statusCode).toBe(201);

    const nodes = await transientNodes(json<any>(call).id);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.transientDigest).toBe(deriveTransientSquadId(definition));
  });

  it("keeps the member and Squad-global override tiers separate in the frozen node", async () => {
    const { status, callId } = await admit("Tiers", {
      members: [{
        memberName: "helper", assistant: inlineAssistant("Tiered"),
        assistantOverrides: { variableValues: { tier: "silver" } },
      }],
      membersOverrides: { variableValues: { tier: "gold" } },
    });
    expect(status).toBe(201);

    const [node] = await transientNodes(callId!);
    // Collapsing these would silently change precedence: the canonical resolver applies the
    // global tier LAST, and a frozen node that merged them could never be un-merged.
    expect(node!.membersOverrides).toEqual({ variableValues: { tier: "gold" } });
    expect((node!.members as Array<Record<string, unknown>>)[0]!.assistantOverrides)
      .toEqual({ variableValues: { tier: "silver" } });
  });

  it("stores no secret material in the frozen node", async () => {
    const { status, callId } = await admit("Secrets", {
      members: [{ memberName: "helper", assistant: inlineAssistant("Plain") }],
    });
    expect(status).toBe(201);
    const [node] = await transientNodes(callId!);
    const printed = JSON.stringify(node);
    for (const marker of ["ciphertext", "clientSecret", "apiKey", "authorization", "privateKey"]) {
      expect(printed.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });

  it("carries no revision, because there is no control-plane row to be a revision of", async () => {
    const { callId } = await admit("Revision", {
      members: [{ memberName: "helper", assistant: inlineAssistant("NoRev") }],
    });
    const [node] = await transientNodes(callId!);
    expect(node!.squadRevision).toBeNull();
    expect(node!.squadId).toBeNull();
  });

  it("freezes a nested inline Squad reached from a transient member's own handoff", async () => {
    // Before 3B.2 an inline member had no `handoffTools` at all: it could be arrived at and
    // never left. Vapi's SquadMemberDTO carries assistantDestinations, so this was a dead end
    // that a Vapi-valid definition would simply fall into.
    const inner = { members: [{ memberName: "deep", assistant: inlineAssistant("Deep") }] };
    const outer = {
      members: [{
        memberName: "helper", assistant: inlineAssistant("Helper"),
        handoffTools: [{ name: "go_deeper", destinations: [{ kind: "transient-squad", squad: inner }] }],
      }],
    };
    const { status, callId } = await admit("Nested", outer);
    expect(status).toBe(201);

    // BOTH definitions are frozen. Discovering only the outer one would leave the Call able to
    // reach a node its universe does not describe.
    const nodes = await transientNodes(callId!);
    expect(nodes.map((row) => row.transientDigest).sort())
      .toEqual([deriveTransientSquadId(outer), deriveTransientSquadId(inner)].sort());
  });

  it("freezes one node when two paths reach the same inline definition", async () => {
    // A diamond. Deduplicated by digest, so the universe describes each definition once.
    const shared = { members: [{ memberName: "shared", assistant: inlineAssistant("Shared") }] };
    const outer = {
      members: [
        {
          memberName: "left", assistant: inlineAssistant("Left"),
          handoffTools: [{ name: "to_shared", destinations: [{ kind: "transient-squad", squad: shared }] }],
        },
        {
          memberName: "right", assistant: inlineAssistant("Right"),
          handoffTools: [{ name: "to_shared", destinations: [{ kind: "transient-squad", squad: shared }] }],
        },
      ],
    };
    const { status, callId } = await admit("Diamond", outer);
    expect(status).toBe(201);

    const nodes = await transientNodes(callId!);
    expect(nodes.filter((row) => row.transientDigest === deriveTransientSquadId(shared))).toHaveLength(1);
    expect(nodes).toHaveLength(2);
  });

  it("normalizes a transient member's tools into the shape a saved member uses", async () => {
    // One handoff engine, not one per origin: after admission the runtime cannot tell an inline
    // member's destinations from a saved member's.
    const inner = { members: [{ memberName: "deep", assistant: inlineAssistant("Deep") }] };
    const { callId } = await admit("Shape", {
      members: [{
        memberName: "helper", assistant: inlineAssistant("Helper"),
        handoffTools: [{ name: "go_deeper", destinations: [{ kind: "transient-squad", squad: inner }] }],
      }],
    });
    const nodes = await transientNodes(callId!);
    const outerNode = nodes.find((row) => row.transientDigest !== deriveTransientSquadId(inner))!;
    const tool = (outerNode.members as Array<any>)[0].handoffTools[0];
    expect(tool.id).toEqual(expect.stringMatching(/^sht_/));
    expect(tool.name).toBe("go_deeper");
    expect(tool.destinations[0].id).toEqual(expect.stringMatching(/^shd_/));
    expect(tool.destinations[0].kind).toBe("transient-squad");
    // Plans and defaults are present, not left undefined for the runtime to guess at.
    expect(tool.contextEngineeringPlan).toBeDefined();
    expect(tool.rejectionPlan).toBeDefined();
  });

  it("derives the same identities when the same definition is admitted twice", async () => {
    // Minted ids would make two admissions of one definition differ in a field nothing semantic
    // depends on, and a retried admission would not be reproducible.
    const definition = {
      members: [{
        memberName: "helper", assistant: inlineAssistant("Helper"),
        handoffTools: [{ name: "noop", destinations: [] }],
      }],
    };
    const first = await admit("Stable A", definition);
    const second = await admit("Stable B", definition);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const a = (await transientNodes(first.callId!))[0]!;
    const b = (await transientNodes(second.callId!))[0]!;
    expect(a.transientDigest).toBe(b.transientDigest);
    expect((a.members as Array<any>)[0].handoffTools[0].id)
      .toBe((b.members as Array<any>)[0].handoffTools[0].id);
  });
});
