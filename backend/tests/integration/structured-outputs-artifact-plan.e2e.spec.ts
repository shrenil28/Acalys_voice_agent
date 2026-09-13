import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  assistantStructuredOutputBindings,
  assistantVersions,
  assistants,
  auditEvents,
} from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Structured Outputs, checkpoint 2: attachment through the Assistant, and what publishing means.
 *
 * The question every test here answers is when a change to an extraction plan starts affecting
 * calls. Acalys has per-user drafts and immutable published versions, which the reference
 * platform does not, so "attach an output" cannot simply mean "it runs now" -- it means what
 * every other Assistant change means, and that has to be provable rather than asserted.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json(response) };
}

async function createAssistant(cookie: string, name: string) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(created.statusCode).toBe(201);
  return { id: json(created).id as string, etag: created.headers.etag as string };
}

async function publish(cookie: string, assistantId: string) {
  const current = await inject({
    method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
  });
  const published = await inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": current.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return json(published);
}

async function createApiKey(cookie: string) {
  const created = await inject({
    method: "POST",
    url: "/dashboard/v1/api-keys",
    headers: { cookie, "idempotency-key": `key-${Math.random()}` },
    payload: {
      name: "artifact plan key",
      scopes: ["assistant:read", "assistant:write", "structured_output:read", "structured_output:write"],
    },
  });
  expect(created.statusCode).toBe(201);
  return json(created).token as string;
}

const BOOLEAN_SCHEMA = { type: "boolean", description: "Whether the caller booked." };

async function createOutput(cookie: string, name: string, extra: Json = {}) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/structured-outputs", headers: { cookie },
    payload: { name, schema: BOOLEAN_SCHEMA, ...extra },
  });
  expect(created.statusCode).toBe(201);
  return json(created).id as string;
}

/** The shared/live attachment, which is what a call would actually resolve. */
async function sharedAttachment(assistantId: string): Promise<string[]> {
  const rows = await database.db.select().from(assistantStructuredOutputBindings)
    .where(eq(assistantStructuredOutputBindings.assistantId, assistantId));
  return rows.map((row) => row.structuredOutputId).sort();
}

async function publishedSnapshot(assistantId: string): Promise<Json> {
  const [assistant] = await database.db.select().from(assistants).where(eq(assistants.id, assistantId));
  const [version] = await database.db.select().from(assistantVersions)
    .where(eq(assistantVersions.id, assistant!.publishedVersionId!));
  return version!.snapshot as Json;
}

let cookie: string;
let orgId: string;
let apiKey: string;
let otherCookie: string;
let otherAssistantId: string;

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);

  const owner = await signup("plan-owner@example.com", "Plan Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
  apiKey = await createApiKey(cookie);

  const other = await signup("plan-other@example.com", "Other Plan Org");
  otherCookie = other.cookie;
  otherAssistantId = (await createAssistant(otherCookie, "Other assistant")).id;
}, 120_000);

afterAll(async () => {
  await app?.close();
});

describe("attaching through the Assistant", () => {
  it("lands a dashboard edit in the caller's draft, and publishing is what makes it real", async () => {
    const assistant = await createAssistant(cookie, "Draft attach");
    const outputId = await createOutput(cookie, "draft_attach");

    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    expect(patched.statusCode).toBe(200);
    // The caller sees their own draft...
    expect(json(patched).artifactPlan.structuredOutputIds).toEqual([outputId]);
    // ...and nothing a call would resolve has changed yet.
    expect(await sharedAttachment(assistant.id)).toEqual([]);

    await publish(cookie, assistant.id);
    expect(await sharedAttachment(assistant.id)).toEqual([outputId]);

    const snapshot = await publishedSnapshot(assistant.id);
    expect(snapshot.schemaVersion).toBe(3);
    expect(snapshot.artifactPlan.structuredOutputIds).toEqual([outputId]);
  });

  it("publishes a detachment, which is the whole reason the plan is frozen explicitly", async () => {
    const assistant = await createAssistant(cookie, "Detach");
    const outputId = await createOutput(cookie, "detach_me");

    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    await publish(cookie, assistant.id);
    expect(await sharedAttachment(assistant.id)).toEqual([outputId]);

    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [] } },
    });
    await publish(cookie, assistant.id);

    // An empty plan is a statement, not silence: the attachment is gone.
    expect(await sharedAttachment(assistant.id)).toEqual([]);
    expect((await publishedSnapshot(assistant.id)).artifactPlan.structuredOutputIds).toEqual([]);
  });

  it("applies an API-key edit to shared live state, like every other API write", async () => {
    const assistant = await createAssistant(cookie, "Api attach");
    const outputId = await createOutput(cookie, "api_attach");

    const patched = await inject({
      method: "PATCH", url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    expect(patched.statusCode).toBe(200);
    expect(await sharedAttachment(assistant.id)).toEqual([outputId]);
  });

  it("keeps assistantIds and artifactPlan.structuredOutputIds as one relationship", async () => {
    const assistant = await createAssistant(cookie, "Two views");
    const key = { authorization: `Bearer ${apiKey}` };

    // Written from the Structured Output side...
    const created = await inject({
      method: "POST", url: "/structured-output", headers: key,
      payload: { name: "two_views", schema: BOOLEAN_SCHEMA, assistantIds: [assistant.id] },
    });
    expect(created.statusCode).toBe(201);
    const outputId = json(created).id;

    // ...and read from the Assistant side.
    const read = await inject({ method: "GET", url: `/assistant/${assistant.id}`, headers: key });
    expect(json(read).artifactPlan.structuredOutputIds).toEqual([outputId]);

    // Detaching from the Assistant side is visible from the Structured Output side.
    await inject({
      method: "PATCH", url: `/assistant/${assistant.id}`, headers: key,
      payload: { artifactPlan: { structuredOutputIds: [] } },
    });
    const output = await inject({ method: "GET", url: `/structured-output/${outputId}`, headers: key });
    expect(json(output).assistantIds).toEqual([]);
  });

  it("refuses a structured output from another organization", async () => {
    const response = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${otherAssistantId}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: ["so_does_not_exist"] } },
    });
    // The assistant itself belongs to the other organization, so it is simply not found.
    expect(response.statusCode).toBe(404);

    const assistant = await createAssistant(cookie, "Cross tenant plan");
    const foreignOutputId = await createOutput(otherCookie, "foreign");
    const refused = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [foreignOutputId] } },
    });
    expect(refused.statusCode).toBe(422);
  });
});

describe("inline structured outputs", () => {
  it("freezes an inline definition into the version rather than creating a saved resource", async () => {
    const assistant = await createAssistant(cookie, "Inline");
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: {
        artifactPlan: {
          structuredOutputs: [{ name: "inline_sentiment", schema: { type: "string", description: "caller mood" } }],
        },
      },
    });
    expect(patched.statusCode).toBe(200);
    await publish(cookie, assistant.id);

    const snapshot = await publishedSnapshot(assistant.id);
    expect(snapshot.artifactPlan.structuredOutputs).toHaveLength(1);
    expect(snapshot.artifactPlan.structuredOutputs[0].name).toBe("inline_sentiment");

    // It is NOT an account-level resource: the customer never created one.
    const list = await inject({ method: "GET", url: "/dashboard/v1/structured-outputs", headers: { cookie } });
    expect(json(list).results.some((row: Json) => row.name === "inline_sentiment")).toBe(false);
  });

  it("holds an inline definition to the same validation a saved one gets", async () => {
    const assistant = await createAssistant(cookie, "Inline invalid");
    const refused = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: {
        artifactPlan: {
          structuredOutputs: [{ name: "bad", type: "regex", regex: "(?=lookahead)", schema: { type: "string" } }],
        },
      },
    });
    expect(refused.statusCode).toBe(422);
  });

  it("refuses two inline outputs with the same name, because results are keyed by it", async () => {
    const assistant = await createAssistant(cookie, "Inline duplicate");
    const refused = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: {
        artifactPlan: {
          structuredOutputs: [
            { name: "same", schema: { type: "string" } },
            { name: "same", schema: { type: "boolean" } },
          ],
        },
      },
    });
    expect(refused.statusCode).toBe(422);
  });

  it("leaves saved attachments alone when only inline definitions are sent", async () => {
    const assistant = await createAssistant(cookie, "Partial plan");
    const outputId = await createOutput(cookie, "kept_attachment");
    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputs: [{ name: "added_inline", schema: { type: "string" } }] } },
    });
    expect(patched.statusCode).toBe(200);
    expect(json(patched).artifactPlan.structuredOutputIds).toEqual([outputId]);
    expect(json(patched).artifactPlan.structuredOutputs).toHaveLength(1);
  });
});

describe("version history", () => {
  it("restores an older version without silently detaching outputs attached since", async () => {
    const assistant = await createAssistant(cookie, "Restore");
    await publish(cookie, assistant.id);
    const firstVersion = await publishedSnapshot(assistant.id);
    expect(firstVersion.artifactPlan.structuredOutputIds).toEqual([]);

    const [firstVersionRow] = await database.db.select({ id: assistantVersions.id })
      .from(assistantVersions)
      .where(and(eq(assistantVersions.assistantId, assistant.id), eq(assistantVersions.label, "v1")));
    const firstVersionId = firstVersionRow!.id;

    const outputId = await createOutput(cookie, "attached_later");
    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    await publish(cookie, assistant.id);
    expect(await sharedAttachment(assistant.id)).toEqual([outputId]);

    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
    });
    const restored = await inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${firstVersionId}/restore`,
      headers: { cookie, "if-match": current.headers.etag as string },
    });
    expect(restored.statusCode).toBe(200);

    // v1 DID own an artifact plan (it was published under V3), and it was empty, so restoring
    // it is a deliberate detachment rather than historical silence.
    expect(await sharedAttachment(assistant.id)).toEqual([]);
  });

  it("keeps a published version's plan immutable when the draft changes afterwards", async () => {
    const assistant = await createAssistant(cookie, "Immutable plan");
    const outputId = await createOutput(cookie, "frozen_output");
    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [outputId] } },
    });
    await publish(cookie, assistant.id);
    const publishedBefore = await publishedSnapshot(assistant.id);

    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds: [] } },
    });

    // The draft changed; the published version -- which is what calls resolve -- did not.
    expect((await publishedSnapshot(assistant.id)).artifactPlan).toEqual(publishedBefore.artifactPlan);
    expect(await sharedAttachment(assistant.id)).toEqual([outputId]);
  });
});

describe("organization compliance mode", () => {
  it("defaults to off and describes what it does", async () => {
    const response = await inject({
      method: "GET", url: "/dashboard/v1/organization/compliance", headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(json(response).mode).toBe("off");
    expect(json(response).updatedAt).toBeNull();
  });

  it("records who changed it, and never claims to be a certification", async () => {
    const updated = await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance", headers: { cookie },
      payload: { mode: "hipaa" },
    });
    expect(updated.statusCode).toBe(200);
    expect(json(updated).mode).toBe("hipaa");
    expect(json(updated).updatedAt).not.toBeNull();
    expect(json(updated).description).toContain("not a compliance certification");

    const audit = await database.db.select().from(auditEvents).where(and(
      eq(auditEvents.orgId, orgId),
      eq(auditEvents.action, "organization.compliance_mode.updated"),
    ));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ fromMode: "off", toMode: "hipaa" });

    // Restored, so later tests in this file see the default.
    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance", headers: { cookie },
      payload: { mode: "off" },
    });
  });

  it("refuses an unknown mode", async () => {
    const response = await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance", headers: { cookie },
      payload: { mode: "gdpr" },
    });
    expect(response.statusCode).toBe(422);
  });

  it("is invisible to another organization", async () => {
    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance", headers: { cookie: otherCookie },
      payload: { mode: "hipaa" },
    });
    const mine = await inject({
      method: "GET", url: "/dashboard/v1/organization/compliance", headers: { cookie },
    });
    expect(json(mine).mode).toBe("off");
  });
});
