import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  assistantStructuredOutputBindings,
  auditEvents,
  outboxEvents,
  structuredOutputRevisions,
  structuredOutputs,
} from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Structured Outputs, checkpoint 1: the domain, both APIs, and the invariants the database owns.
 *
 * Everything goes through the real HTTP surface against real PostgreSQL. The guarantees being
 * proven -- an immutable revision per distinct definition, a refused schema-type change, tenant
 * isolation that survives a hostile SQL statement -- are properties of what actually committed.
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
  return json(created).id as string;
}

async function createApiKey(cookie: string, scopes: string[]) {
  const created = await inject({
    method: "POST",
    url: "/dashboard/v1/api-keys",
    headers: { cookie, "idempotency-key": `key-${Math.random()}` },
    payload: { name: `key ${scopes.join(",")}`, scopes },
  });
  expect(created.statusCode).toBe(201);
  return json(created).token as string;
}

const BOOLEAN_SCHEMA = { type: "boolean", description: "Whether the caller booked an appointment." };

async function createOutput(cookie: string, payload: Json) {
  return inject({
    method: "POST",
    url: "/dashboard/v1/structured-outputs",
    headers: { cookie },
    payload,
  });
}

type Org = { cookie: string; orgId: string; assistantId: string; apiKey: string };

let orgA: Org;
let orgB: Org;

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);

  const a = await signup("so-a@example.com", "Org A");
  const b = await signup("so-b@example.com", "Org B");
  orgA = {
    cookie: a.cookie,
    orgId: a.body.organization.id,
    assistantId: await createAssistant(a.cookie, "A assistant"),
    apiKey: await createApiKey(a.cookie, ["structured_output:read", "structured_output:write", "assistant:read"]),
  };
  orgB = {
    cookie: b.cookie,
    orgId: b.body.organization.id,
    assistantId: await createAssistant(b.cookie, "B assistant"),
    apiKey: await createApiKey(b.cookie, ["structured_output:read", "structured_output:write"]),
  };
}, 120_000);

afterAll(async () => {
  await app?.close();
});

describe("structured output CRUD", () => {
  it("creates a definition and mints exactly one immutable revision", async () => {
    const created = await createOutput(orgA.cookie, {
      name: "booking_made",
      description: "Did the caller book?",
      schema: BOOLEAN_SCHEMA,
    });
    expect(created.statusCode).toBe(201);
    const output = json(created);
    expect(output.id).toMatch(/^so_/);
    expect(output.type).toBe("ai");
    expect(output.conditions).toEqual([]);
    expect(output.assistantIds).toEqual([]);
    expect(created.headers.etag).toBeDefined();

    const revisions = await database.db.select().from(structuredOutputRevisions)
      .where(eq(structuredOutputRevisions.structuredOutputId, output.id));
    expect(revisions).toHaveLength(1);
    expect(revisions[0]!.name).toBe("booking_made");
    expect(revisions[0]!.definitionHash).toMatch(/^[0-9a-f]{64}$/);

    const [row] = await database.db.select().from(structuredOutputs).where(eq(structuredOutputs.id, output.id));
    expect(row!.currentRevisionId).toBe(revisions[0]!.id);
  });

  it("records an audit row and an internal event that carry no schema or prompt", async () => {
    const created = await createOutput(orgA.cookie, { name: "audited", schema: BOOLEAN_SCHEMA });
    const id = json(created).id;

    const audit = await database.db.select().from(auditEvents)
      .where(and(eq(auditEvents.resourceId, id), eq(auditEvents.action, "structured_output.created")));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]!.metadata)).not.toContain("boolean");

    const events = await database.db.select().from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, id), eq(outboxEvents.eventType, "structured_output.created")));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.payload)).not.toContain("Whether the caller booked");
  });

  it("reuses the revision when an edit returns a definition to a previous meaning", async () => {
    const created = await createOutput(orgA.cookie, { name: "round_trip", schema: BOOLEAN_SCHEMA });
    const id = json(created).id;

    await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { name: "renamed" },
    });
    await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { name: "round_trip" },
    });

    const revisions = await database.db.select().from(structuredOutputRevisions)
      .where(eq(structuredOutputRevisions.structuredOutputId, id));
    // Two distinct meanings were ever expressed, not three.
    expect(revisions).toHaveLength(2);
  });

  it("does not mint a revision for an attachment change", async () => {
    const created = await createOutput(orgA.cookie, { name: "attach_only", schema: BOOLEAN_SCHEMA });
    const id = json(created).id;

    await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { assistantIds: [orgA.assistantId] },
    });

    const revisions = await database.db.select().from(structuredOutputRevisions)
      .where(eq(structuredOutputRevisions.structuredOutputId, id));
    expect(revisions).toHaveLength(1);
  });

  it("refuses a stale If-Match rather than overwriting a concurrent edit", async () => {
    const created = await createOutput(orgA.cookie, { name: "concurrent", schema: BOOLEAN_SCHEMA });
    const id = json(created).id;
    const staleEtag = created.headers.etag as string;

    const first = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`,
      headers: { cookie: orgA.cookie, "if-match": staleEtag },
      payload: { description: "first writer" },
    });
    expect(first.statusCode).toBe(200);

    const second = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`,
      headers: { cookie: orgA.cookie, "if-match": staleEtag },
      payload: { description: "second writer" },
    });
    expect(second.statusCode).toBe(412);
  });

  it("replays an idempotent create instead of making a second definition", async () => {
    const payload = { name: "idempotent", schema: BOOLEAN_SCHEMA };
    const headers = { cookie: orgA.cookie, "idempotency-key": "so-create-once" };
    const first = await inject({ method: "POST", url: "/dashboard/v1/structured-outputs", headers, payload });
    const second = await inject({ method: "POST", url: "/dashboard/v1/structured-outputs", headers, payload });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(json(second).id).toBe(json(first).id);
  });
});

describe("schemaOverride", () => {
  async function outputWithSchema(schema: Json) {
    const created = await createOutput(orgA.cookie, { name: `override_${Math.random().toString(36).slice(2, 8)}`, schema });
    expect(created.statusCode).toBe(201);
    return json(created).id as string;
  }

  it("refuses a top-level type change without the override", async () => {
    const id = await outputWithSchema({ type: "boolean" });
    const response = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { schema: { type: "object", properties: { booked: { type: "boolean" } } } },
    });
    expect(response.statusCode).toBe(409);
    expect(json(response).error.code).toBe("STRUCTURED_OUTPUT_SCHEMA_TYPE_CHANGE_REFUSED");
  });

  it("allows it with exactly ?schemaOverride=true", async () => {
    const id = await outputWithSchema({ type: "boolean" });
    const response = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}?schemaOverride=true`, headers: { cookie: orgA.cookie },
      payload: { schema: { type: "object", properties: { booked: { type: "boolean" } } } },
    });
    expect(response.statusCode).toBe(200);
    expect(json(response).schema.type).toBe("object");
  });

  it("treats every other value as not requesting an override", async () => {
    for (const value of ["1", "TRUE", "yes", "True", ""]) {
      const id = await outputWithSchema({ type: "string" });
      const response = await inject({
        method: "PATCH",
        url: `/dashboard/v1/structured-outputs/${id}?schemaOverride=${encodeURIComponent(value)}`,
        headers: { cookie: orgA.cookie },
        payload: { schema: { type: "array", items: { type: "string" } } },
      });
      expect(response.statusCode, `schemaOverride=${value} must not enable a type change`).toBe(409);
    }
  });

  it("does not require the override for a nested schema change", async () => {
    const id = await outputWithSchema({ type: "object", properties: { a: { type: "string" } } });
    const response = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { schema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } } },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe("definition validation", () => {
  it("refuses a regex output with no pattern, and an AI output carrying one", async () => {
    const noPattern = await createOutput(orgA.cookie, { name: "r1", type: "regex", schema: { type: "string" } });
    expect(noPattern.statusCode).toBe(422);

    const aiWithPattern = await createOutput(orgA.cookie, {
      name: "r2", type: "ai", schema: { type: "string" }, regex: "\\d+",
    });
    expect(aiWithPattern.statusCode).toBe(422);
  });

  it("refuses a model configuration on a regex output, because the worker would ignore it", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "r3", type: "regex", regex: "\\d+", schema: { type: "string" },
      model: { provider: "openai", model: "gpt-4.1" },
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses an object schema for a regex output", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "r4", type: "regex", regex: "\\d+", schema: { type: "object", properties: {} },
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses a regex that cannot be matched in linear time", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "r5", type: "regex", regex: "(?=lookahead)", schema: { type: "string" },
    });
    expect(response.statusCode).toBe(422);
    expect(JSON.stringify(json(response).error.details)).toContain("Lookahead");
  });

  it("accepts a valid regex output", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "order_id", type: "regex", regex: "/ORD-\\d{6}/i", schema: { type: "string" },
    });
    expect(response.statusCode).toBe(201);
    expect(json(response).regex).toBe("/ORD-\\d{6}/i");
  });

  it("refuses a schema keyword the validator would ignore", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "weird", schema: { type: "object", unevaluatedProperties: false },
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses a schema nested past the documented depth", async () => {
    let schema: Json = { type: "string" };
    for (let depth = 0; depth < 15; depth += 1) schema = { type: "object", properties: { child: schema } };
    const response = await createOutput(orgA.cookie, { name: "deep", schema });
    expect(response.statusCode).toBe(422);
  });

  it("never stores a prototype-polluting property name", async () => {
    /**
     * Two layers have to hold, and this proves the outcome rather than which one acted: the
     * HTTP body parser strips `__proto__` before the service ever sees it, and the schema
     * validator refuses it for any caller that does not come through that parser (an inline
     * artifact-plan definition, a transient run). What must never happen is the key reaching
     * storage.
     */
    const response = await createOutput(orgA.cookie, {
      name: "pollution", schema: { type: "object", properties: { __proto__: { type: "string" } } },
    });
    expect([201, 422]).toContain(response.statusCode);
    if (response.statusCode === 201) {
      const stored = json(response).schema;
      expect(Object.prototype.hasOwnProperty.call(stored.properties, "__proto__")).toBe(false);
      expect(JSON.stringify(stored)).not.toContain("__proto__");
    }
  });

  it("accepts composition and conditional keywords", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "composed",
      schema: {
        type: "object",
        properties: { kind: { type: "string", enum: ["a", "b"] }, value: { type: "number", minimum: 0 } },
        required: ["kind"],
        allOf: [{ type: "object" }],
        if: { type: "object", properties: { kind: { const: "a" } } },
        then: { type: "object", required: ["value"] },
      },
    });
    expect(response.statusCode).toBe(201);
  });

  it("refuses a custom prompt that references no conversation", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "bad_prompt", schema: { type: "string" },
      model: {
        provider: "openai", model: "gpt-4.1",
        messages: [{ role: "system", content: "Extract {{structuredOutput.name}} from nothing." }],
      },
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses a custom prompt that references no structured output", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "bad_prompt_2", schema: { type: "string" },
      model: {
        provider: "openai", model: "gpt-4.1",
        messages: [{ role: "system", content: "Extract something from {{transcript}}." }],
      },
    });
    expect(response.statusCode).toBe(422);
  });

  it("accepts a custom prompt that references both", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "good_prompt", schema: { type: "string" },
      model: {
        provider: "openai", model: "gpt-4.1", temperature: 0.2, maxTokens: 500,
        messages: [
          { role: "system", content: "Extract {{structuredOutput.name}} ({{structuredOutput.description}})." },
          { role: "user", content: "Transcript: {{transcript}}" },
        ],
      },
    });
    expect(response.statusCode).toBe(201);
  });

  it("refuses a name longer than the documented 40 characters", async () => {
    const response = await createOutput(orgA.cookie, { name: "x".repeat(41), schema: BOOLEAN_SCHEMA });
    expect(response.statusCode).toBe(422);
  });

  it("refuses workflowIds with a cross-domain dependency error rather than ignoring them", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "workflow_linked", schema: BOOLEAN_SCHEMA, workflowIds: ["wf_1"],
    });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("STRUCTURED_OUTPUT_WORKFLOWS_UNSUPPORTED");
  });

  it("accepts an empty workflowIds array, which asks for nothing", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "no_workflows", schema: BOOLEAN_SCHEMA, workflowIds: [],
    });
    expect(response.statusCode).toBe(201);
  });
});

describe("conditions", () => {
  it("stores every documented condition type", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "gated",
      schema: BOOLEAN_SCHEMA,
      conditions: [
        { type: "minMessages", count: 4 },
        { type: "minCallDuration", seconds: 10 },
        { type: "endedReason", operator: "notOneOf", values: ["customer-did-not-answer"] },
      ],
    });
    expect(response.statusCode).toBe(201);
    expect(json(response).conditions).toHaveLength(3);
  });

  it("treats null as clearing the gate and omission as leaving it alone", async () => {
    const created = await createOutput(orgA.cookie, {
      name: "clearable", schema: BOOLEAN_SCHEMA, conditions: [{ type: "minMessages", count: 4 }],
    });
    const id = json(created).id;

    const untouched = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { description: "unrelated" },
    });
    expect(json(untouched).conditions).toHaveLength(1);

    const cleared = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
      payload: { conditions: null },
    });
    expect(json(cleared).conditions).toEqual([]);
  });

  it("accepts count 0, which removes the runtime default minimum", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "always_runs", schema: BOOLEAN_SCHEMA, conditions: [{ type: "minMessages", count: 0 }],
    });
    expect(response.statusCode).toBe(201);
    expect(json(response).conditions[0].count).toBe(0);
  });

  it("refuses an endedReason condition with no values", async () => {
    const response = await createOutput(orgA.cookie, {
      name: "empty_reasons", schema: BOOLEAN_SCHEMA,
      conditions: [{ type: "endedReason", operator: "oneOf", values: [] }],
    });
    expect(response.statusCode).toBe(422);
  });
});

describe("list", () => {
  it("returns the reference platform's envelope, filtered and paged", async () => {
    const { cookie } = await signup("so-list@example.com", "List Org");
    for (const name of ["alpha", "beta", "gamma"]) {
      expect((await createOutput(cookie, { name, schema: BOOLEAN_SCHEMA })).statusCode).toBe(201);
    }

    const all = await inject({ method: "GET", url: "/dashboard/v1/structured-outputs", headers: { cookie } });
    expect(all.statusCode).toBe(200);
    const page = json(all);
    expect(page.results).toHaveLength(3);
    expect(page.metadata).toMatchObject({ itemsPerPage: 100, totalItems: 3, currentPage: 1, totalPages: 1, hasNextPage: false });

    const byName = await inject({
      method: "GET", url: "/dashboard/v1/structured-outputs?name=beta", headers: { cookie },
    });
    expect(json(byName).results).toHaveLength(1);
    expect(json(byName).results[0].name).toBe("beta");

    const paged = await inject({
      method: "GET", url: "/dashboard/v1/structured-outputs?limit=2&page=1", headers: { cookie },
    });
    expect(json(paged).results).toHaveLength(2);
    expect(json(paged).metadata).toMatchObject({ totalItems: 3, totalPages: 2, hasNextPage: true });

    const second = await inject({
      method: "GET", url: "/dashboard/v1/structured-outputs?limit=2&page=2", headers: { cookie },
    });
    expect(json(second).results).toHaveLength(1);
    expect(json(second).metadata.hasNextPage).toBe(false);
  });

  it("pages without repeating or dropping a row when timestamps collide", async () => {
    const { cookie } = await signup("so-page@example.com", "Paging Org");
    for (let index = 0; index < 10; index += 1) {
      await createOutput(cookie, { name: `row_${index}`, schema: BOOLEAN_SCHEMA });
    }
    const seen = new Set<string>();
    for (const page of [1, 2, 3, 4, 5]) {
      const response = await inject({
        method: "GET", url: `/dashboard/v1/structured-outputs?limit=2&page=${page}`, headers: { cookie },
      });
      for (const row of json(response).results) seen.add(row.id);
    }
    expect(seen.size).toBe(10);
  });
});

describe("assistant attachment", () => {
  it("writes the shared selection for an API-key caller, and reads it back both ways", async () => {
    const created = await inject({
      method: "POST", url: "/structured-output",
      headers: { authorization: `Bearer ${orgA.apiKey}` },
      payload: { name: "api_attached", schema: BOOLEAN_SCHEMA, assistantIds: [orgA.assistantId] },
    });
    expect(created.statusCode).toBe(201);
    const id = json(created).id;
    expect(json(created).assistantIds).toEqual([orgA.assistantId]);

    const bindings = await database.db.select().from(assistantStructuredOutputBindings)
      .where(eq(assistantStructuredOutputBindings.structuredOutputId, id));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.assistantId).toBe(orgA.assistantId);

    const read = await inject({
      method: "GET", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` },
    });
    expect(json(read).assistantIds).toEqual([orgA.assistantId]);
  });

  it("detaches when a later write omits the assistant, without touching other outputs", async () => {
    const key = { authorization: `Bearer ${orgA.apiKey}` };
    const first = json(await inject({
      method: "POST", url: "/structured-output", headers: key,
      payload: { name: "keeps_attachment", schema: BOOLEAN_SCHEMA, assistantIds: [orgA.assistantId] },
    })).id;
    const second = json(await inject({
      method: "POST", url: "/structured-output", headers: key,
      payload: { name: "loses_attachment", schema: BOOLEAN_SCHEMA, assistantIds: [orgA.assistantId] },
    })).id;

    const detached = await inject({
      method: "PATCH", url: `/structured-output/${second}`, headers: key, payload: { assistantIds: [] },
    });
    expect(detached.statusCode).toBe(200);
    expect(json(detached).assistantIds).toEqual([]);

    const untouched = await inject({ method: "GET", url: `/structured-output/${first}`, headers: key });
    expect(json(untouched).assistantIds).toEqual([orgA.assistantId]);
  });

  it("refuses an assistant from another organization", async () => {
    const response = await inject({
      method: "POST", url: "/structured-output",
      headers: { authorization: `Bearer ${orgA.apiKey}` },
      payload: { name: "cross_tenant", schema: BOOLEAN_SCHEMA, assistantIds: [orgB.assistantId] },
    });
    expect(response.statusCode).toBe(422);
  });

  it("keeps a dashboard user's attachment in their own draft until it is published", async () => {
    const created = await createOutput(orgA.cookie, {
      name: "draft_attached", schema: BOOLEAN_SCHEMA, assistantIds: [orgA.assistantId],
    });
    expect(created.statusCode).toBe(201);
    const id = json(created).id;

    // The dashboard shows the caller their own pending attachment...
    const dashboard = await inject({
      method: "GET", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie },
    });
    expect(json(dashboard).assistantIds).toEqual([orgA.assistantId]);
    expect(json(dashboard).publishedAssistantIds).toEqual([]);
    expect(json(dashboard).hasUnpublishedAssistantChanges).toBe(true);

    // ...while the shared state every other client sees is still unattached.
    const viaApiKey = await inject({
      method: "GET", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` },
    });
    expect(json(viaApiKey).assistantIds).toEqual([]);

    const shared = await database.db.select().from(assistantStructuredOutputBindings)
      .where(eq(assistantStructuredOutputBindings.structuredOutputId, id));
    expect(shared).toHaveLength(0);
  });
});

describe("deletion", () => {
  it("returns the deleted resource and keeps its revisions", async () => {
    const created = await createOutput(orgA.cookie, { name: "deletable", schema: BOOLEAN_SCHEMA });
    const id = json(created).id;

    const removed = await inject({
      method: "DELETE", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` },
    });
    expect(removed.statusCode).toBe(200);
    expect(json(removed).id).toBe(id);

    const gone = await inject({
      method: "GET", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` },
    });
    expect(gone.statusCode).toBe(404);

    // The definition's meaning survives, which is what a historical result resolves through.
    const revisions = await database.db.select().from(structuredOutputRevisions)
      .where(eq(structuredOutputRevisions.structuredOutputId, id));
    expect(revisions.length).toBeGreaterThanOrEqual(1);

    const [row] = await database.db.select().from(structuredOutputs).where(eq(structuredOutputs.id, id));
    expect(row!.deletedAt).not.toBeNull();
  });

  it("detaches from assistants as part of the delete", async () => {
    const key = { authorization: `Bearer ${orgA.apiKey}` };
    const id = json(await inject({
      method: "POST", url: "/structured-output", headers: key,
      payload: { name: "attached_then_deleted", schema: BOOLEAN_SCHEMA, assistantIds: [orgA.assistantId] },
    })).id;

    expect((await inject({ method: "DELETE", url: `/structured-output/${id}`, headers: key })).statusCode).toBe(200);

    const bindings = await database.db.select().from(assistantStructuredOutputBindings)
      .where(eq(assistantStructuredOutputBindings.structuredOutputId, id));
    expect(bindings).toHaveLength(0);
  });

  it("excludes a deleted definition from list results", async () => {
    const { cookie } = await signup("so-del@example.com", "Delete Org");
    const id = json(await createOutput(cookie, { name: "temporary", schema: BOOLEAN_SCHEMA })).id;
    await inject({ method: "DELETE", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie } });

    const list = await inject({ method: "GET", url: "/dashboard/v1/structured-outputs", headers: { cookie } });
    expect(json(list).results).toHaveLength(0);
    expect(json(list).metadata.totalItems).toBe(0);
  });
});

describe("tenant isolation", () => {
  it("hides another organization's definition from every route", async () => {
    const id = json(await createOutput(orgB.cookie, { name: "b_private", schema: BOOLEAN_SCHEMA })).id;

    const reads = [
      await inject({ method: "GET", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` } }),
      await inject({ method: "GET", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie } }),
    ];
    for (const response of reads) expect(response.statusCode).toBe(404);

    const writes = [
      await inject({
        method: "PATCH", url: `/structured-output/${id}`,
        headers: { authorization: `Bearer ${orgA.apiKey}` }, payload: { name: "stolen" },
      }),
      await inject({
        method: "DELETE", url: `/structured-output/${id}`, headers: { authorization: `Bearer ${orgA.apiKey}` },
      }),
    ];
    for (const response of writes) expect(response.statusCode).toBe(404);

    const stillThere = await inject({
      method: "GET", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgB.cookie },
    });
    expect(json(stillThere).name).toBe("b_private");
  });

  it("refuses a permission-less API key", async () => {
    const { cookie } = await signup("so-scope@example.com", "Scope Org");
    const readOnly = await createApiKey(cookie, ["structured_output:read"]);
    const created = await inject({
      method: "POST", url: "/structured-output",
      headers: { authorization: `Bearer ${readOnly}` },
      payload: { name: "no_write", schema: BOOLEAN_SCHEMA },
    });
    expect(created.statusCode).toBe(403);
  });
});

describe("database invariants", () => {
  /** The full text of a rejected statement, so a wrong constraint cannot pass as the right one. */
  async function rejection(statement: string): Promise<string> {
    try {
      await database.db.execute(sql.raw(statement));
      return "";
    } catch (error) {
      const parts: string[] = [];
      let current: unknown = error;
      while (current instanceof Error) {
        parts.push(current.message);
        current = (current as { cause?: unknown }).cause;
      }
      return parts.join(" | ");
    }
  }

  it("refuses a binding that crosses organizations, even by direct SQL", async () => {
    const id = json(await createOutput(orgA.cookie, { name: "sql_guarded", schema: BOOLEAN_SCHEMA })).id;
    const message = await rejection(
      `INSERT INTO assistant_structured_output_bindings (org_id, assistant_id, structured_output_id, position)
       VALUES ('${orgB.orgId}', '${orgB.assistantId}', '${id}', 0)`,
    );
    expect(message).toContain("same-organization");
  });

  it("refuses attaching a deleted definition, even by direct SQL", async () => {
    const id = json(await createOutput(orgA.cookie, { name: "deleted_attach", schema: BOOLEAN_SCHEMA })).id;
    await inject({ method: "DELETE", url: `/dashboard/v1/structured-outputs/${id}`, headers: { cookie: orgA.cookie } });
    const message = await rejection(
      `INSERT INTO assistant_structured_output_bindings (org_id, assistant_id, structured_output_id, position)
       VALUES ('${orgA.orgId}', '${orgA.assistantId}', '${id}', 99)`,
    );
    expect(message).toContain("deleted structured output");
  });

  it("refuses editing a revision", async () => {
    const id = json(await createOutput(orgA.cookie, { name: "immutable_rev", schema: BOOLEAN_SCHEMA })).id;
    const message = await rejection(
      `UPDATE structured_output_revisions SET name = 'tampered' WHERE structured_output_id = '${id}'`,
    );
    expect(message).toContain("immutable");
  });

  it("refuses a regex row with no pattern and an AI row carrying one", async () => {
    const missing = await rejection(
      `INSERT INTO structured_outputs (id, org_id, name, type, schema)
       VALUES ('so_bad_1', '${orgA.orgId}', 'bad', 'regex', '{"type":"string"}'::jsonb)`,
    );
    expect(missing).toContain("structured_outputs_regex_shape_chk");

    const stray = await rejection(
      `INSERT INTO structured_outputs (id, org_id, name, type, schema, regex)
       VALUES ('so_bad_2', '${orgA.orgId}', 'bad', 'ai', '{"type":"string"}'::jsonb, '\\d+')`,
    );
    expect(stray).toContain("structured_outputs_regex_shape_chk");
  });

  it("refuses a model configuration on a regex row", async () => {
    const message = await rejection(
      `INSERT INTO structured_outputs (id, org_id, name, type, schema, regex, model)
       VALUES ('so_bad_3', '${orgA.orgId}', 'bad', 'regex', '{"type":"string"}'::jsonb, '\\d+', '{"provider":"openai"}'::jsonb)`,
    );
    expect(message).toContain("structured_outputs_model_shape_chk");
  });

  it("refuses a name longer than 40 characters at the database layer", async () => {
    const message = await rejection(
      `INSERT INTO structured_outputs (id, org_id, name, schema)
       VALUES ('so_bad_4', '${orgA.orgId}', '${"x".repeat(41)}', '{"type":"string"}'::jsonb)`,
    );
    expect(message).toContain("structured_outputs_name_check");
  });
});
