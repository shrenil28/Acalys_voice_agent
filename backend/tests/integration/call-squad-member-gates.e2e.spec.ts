import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { AssistantVersionSnapshotSchema } from "../../src/modules/assistants/assistant-version.schemas.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * M2F: Call admission judges every Squad member a handoff can reach, not only the entry version.
 *
 * A member this deployment cannot run, or an inline member carrying configuration no published
 * Assistant may, is refused before the Call starts -- instead of failing mid-call, right after the
 * caller was told they are being connected.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

describe.sequential("Squad member admission gates", () => {
  let app: NestFastifyApplication;
  let cookie: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "member-gates@example.com", password: PASSWORD, organizationName: "Member Gates Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** A published Assistant, optionally on a given voice. */
  async function publishedAssistant(name: string, voice?: Record<string, unknown>): Promise<string> {
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    let etag = created.headers.etag as string;
    if (voice) {
      const patched = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/voice`,
        headers: { cookie, "if-match": etag }, payload: voice,
      });
      expect(patched.statusCode, patched.body).toBe(200);
      etag = patched.headers.etag as string;
    }
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": etag }, payload: {},
    });
    expect(published.statusCode, published.body).toBe(200);
    return assistant.id as string;
  }

  async function squad(label: string, members: Array<Record<string, unknown>>): Promise<string> {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: { name: `Gates ${label}`, entryMemberName: "greeter", members },
    });
    expect(response.statusCode, response.body).toBe(201);
    return json<any>(response).id as string;
  }

  const handoffTo = (memberName: string) => [{
    name: `handoff_to_${memberName}`,
    destinations: [{ kind: "member", toMemberName: memberName }],
    contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
  }];

  function callFor(squadId: string) {
    return inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, squadId } });
  }

  /** A schema-valid inline Assistant; parsed here so a malformed fixture fails loudly, never silently skips the gate. */
  function inlineAssistant(model: string): Record<string, unknown> {
    const candidate = {
      schemaVersion: 2, name: "Inline helper", reusableTools: [], tools: [], files: [],
      transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" },
      model: { provider: "openai", model, temperature: 0.5, systemPrompt: "You help.", firstMessage: "", firstMessageMode: "user-speaks-first" },
      voice: { provider: "openai", voiceId: "alloy", name: "Alloy" },
      analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
      advanced: {
        silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false,
        transcriptPlan: { enabled: true, assistantName: "", userName: "" },
      },
    };
    const parsed = AssistantVersionSnapshotSchema.safeParse(candidate);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    return candidate;
  }

  it("admits a Squad whose every reachable member this deployment can run", async () => {
    const greeter = await publishedAssistant("Gates greeter ok");
    const billing = await publishedAssistant("Gates billing ok", { provider: "deepgram", voiceId: "thalia", name: "Thalia", model: "aura-2" });
    const squadId = await squad("ok", [
      { assistantId: greeter, memberName: "greeter", handoffTools: handoffTo("billing") },
      { assistantId: billing, memberName: "billing" },
    ]);
    const created = await callFor(squadId);
    expect(created.statusCode, created.body).toBe(201);
  });

  it("refuses a Squad whose non-entry member uses a voice this deployment cannot run, naming the member", async () => {
    const greeter = await publishedAssistant("Gates greeter cartesia");
    const billing = await publishedAssistant("Gates billing cartesia", { provider: "cartesia", voiceId: "v1", name: "Cartesia voice" });
    const squadId = await squad("cartesia", [
      { assistantId: greeter, memberName: "greeter", handoffTools: handoffTo("billing") },
      { assistantId: billing, memberName: "billing" },
    ]);
    const refused = await callFor(squadId);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain("RUNTIME_PIPELINE_UNSUPPORTED");
    expect(refused.body).toContain("billing");
    expect(refused.body).toContain("cartesia");
  });

  it("refuses an inline member whose model no published Assistant may use, naming the member", async () => {
    const greeter = await publishedAssistant("Gates greeter inline");
    const squadId = await squad("inline", [
      { assistantId: greeter, memberName: "greeter", handoffTools: handoffTo("helper") },
      { transientAssistant: inlineAssistant("gpt-imaginary-model"), memberName: "helper" },
    ]);
    const refused = await callFor(squadId);
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.body).toContain("MODEL_NOT_IN_CATALOG");
    expect(refused.body).toContain("helper");
  });

  it("admits an inline member whose configuration a published Assistant could run", async () => {
    const greeter = await publishedAssistant("Gates greeter inline ok");
    const squadId = await squad("inline-ok", [
      { assistantId: greeter, memberName: "greeter", handoffTools: handoffTo("helper") },
      { transientAssistant: inlineAssistant("gpt-4o"), memberName: "helper" },
    ]);
    const created = await callFor(squadId);
    expect(created.statusCode, created.body).toBe(201);
  });
});
