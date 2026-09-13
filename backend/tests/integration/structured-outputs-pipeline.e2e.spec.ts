import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callArtifacts,
  callArtifactMessages,
  callStructuredOutputAnalyses,
  callStructuredOutputPins,
  providerUsageEvents,
  structuredOutputRuns,
} from "../../src/common/db/schema.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { StructuredOutputRunService } from "../../src/modules/structured-outputs/structured-output-run.service.js";
import { StructuredOutputWorkerConsumer } from "../../src/modules/structured-outputs/structured-output-worker.consumer.js";
import { newId } from "../../src/common/security/ids.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Structured Outputs, checkpoint 3: a Call ends and a result appears.
 *
 * The whole durable pipeline against real PostgreSQL -- terminal scheduling, plan expansion
 * from the frozen version, pinned revisions, conditions, regex and AI extraction, schema
 * validation, compliance storage, usage accounting, retries and crash recovery.
 *
 * Only the network edge is substituted: the deterministic model execution configured for the
 * test environment answers from the schema. Everything else -- context building, prompts,
 * parsing, validation, persistence -- is the code that runs in production. Mocking the
 * Structured Output service itself would prove nothing about any of it.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;
let runs: StructuredOutputRunService;
let worker: StructuredOutputWorkerConsumer;
let calls: CallService;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), orgId: json(response).organization.id as string };
}

async function apiKeyFor(cookie: string) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/api-keys",
    headers: { cookie, "idempotency-key": `key-${Math.random()}` },
    payload: { name: "pipeline", scopes: ["call:read", "call:write", "assistant:read", "structured_output:read", "structured_output:write"] },
  });
  expect(created.statusCode).toBe(201);
  return json(created).token as string;
}

async function createOutput(cookie: string, payload: Json) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/structured-outputs", headers: { cookie }, payload,
  });
  expect(created.statusCode, created.body).toBe(201);
  return json(created).id as string;
}

/** An Assistant with a published version that runs the given outputs. */
async function publishedAssistant(cookie: string, name: string, structuredOutputIds: string[], inline: Json[] = []) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(created.statusCode).toBe(201);
  const assistantId = json(created).id as string;

  if (structuredOutputIds.length > 0 || inline.length > 0) {
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds, structuredOutputs: inline } },
    });
    expect(patched.statusCode, patched.body).toBe(200);
  }

  const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
  });
  expect(published.statusCode, published.body).toBe(200);
  return assistantId;
}

/** A Call, admitted through the real API so it freezes a resolution and its pins. */
async function createCall(apiKey: string, assistantId: string) {
  const created = await inject({
    method: "POST", url: "/call",
    headers: { authorization: `Bearer ${apiKey}`, "idempotency-key": `call-${Math.random()}` },
    payload: { transport: { type: "web" }, assistantId },
  });
  expect(created.statusCode, created.body).toBe(201);
  return json(created).id as string;
}

/**
 * The conversation the extraction reads, written where the runtime would have written it.
 *
 * Through the real tables, including the transcript artifact the messages hang off, because the
 * extraction reads the durable substrate rather than anything a test could hand it directly.
 */
async function seedConversation(orgId: string, callId: string, turns: Array<{ role: "user" | "assistant"; content: string }>) {
  const artifactId = `${callId}-transcript`;
  await database.db.insert(callArtifacts).values({
    id: artifactId,
    orgId,
    callId,
    kind: "transcript",
    state: "pending",
    desiredCapture: true,
  }).onConflictDoNothing();

  let sequence = 0;
  for (const turn of turns) {
    sequence += 1;
    await database.db.insert(callArtifactMessages).values({
      id: `${callId}-m${sequence}`,
      orgId,
      callId,
      artifactId,
      executionAttempt: 1,
      sequence,
      role: turn.role,
      content: turn.content,
      speakerLabel: turn.role === "user" ? "User" : "AI",
      msFromStart: sequence * 1000,
    });
  }
}

async function endCall(orgId: string, callId: string, endedReason = "customer-ended-call") {
  await calls.transition(orgId, callId, "ended", { actorType: "system", reason: "test", endedReason });
}

/**
 * Expand pending analyses into runs WITHOUT executing them.
 *
 * For tests that need to claim runs themselves: a full tick would execute the batch first and
 * leave nothing to claim.
 */
async function expandOnly() {
  const claimed = await runs.claimAnalyses("expander", 50, 60_000);
  for (const entry of claimed) await runs.expand(entry.analysis, entry.leaseToken);
}

/** One full worker pass: expand what is pending, then execute what is queued. */
async function drainWorker(passes = 4) {
  for (let pass = 0; pass < passes; pass += 1) await worker.tick();
}

async function runsFor(callId: string) {
  return database.db.select().from(structuredOutputRuns)
    .where(eq(structuredOutputRuns.callId, callId))
    .orderBy(asc(structuredOutputRuns.planKey));
}

let owner: { cookie: string; orgId: string };
let apiKey: string;

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  runs = app.get(StructuredOutputRunService);
  /**
   * Constructed directly rather than resolved from the API container.
   *
   * The worker consumer belongs to the WORKER process, and the API does not register it -- a
   * deployment where the API quietly processed extractions would be exactly the coupling the
   * separate worker exists to avoid. The test drives the real consumer over the real services.
   */
  worker = new StructuredOutputWorkerConsumer(runs);
  calls = app.get(CallService);

  owner = await signup("pipeline@example.com", "Pipeline Org");
  apiKey = await apiKeyFor(owner.cookie);
}, 180_000);

afterAll(async () => {
  await app?.close();
});

describe("scheduling", () => {
  it("schedules analysis in the Call's own terminal transaction, exactly once", async () => {
    const outputId = await createOutput(owner.cookie, { name: "booked", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Scheduling", [outputId]);
    const callId = await createCall(apiKey, assistantId);

    // Nothing is scheduled while the Call is live.
    expect(await database.db.select().from(callStructuredOutputAnalyses)
      .where(eq(callStructuredOutputAnalyses.callId, callId))).toHaveLength(0);

    await endCall(owner.orgId, callId);
    const scheduled = await database.db.select().from(callStructuredOutputAnalyses)
      .where(eq(callStructuredOutputAnalyses.callId, callId));
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.state).toBe("pending");

    // A duplicate terminal event -- a carrier callback racing the runtime -- schedules nothing.
    await endCall(owner.orgId, callId);
    expect(await database.db.select().from(callStructuredOutputAnalyses)
      .where(eq(callStructuredOutputAnalyses.callId, callId))).toHaveLength(1);
  });

  it("pins the revision each saved output was admitted with", async () => {
    const outputId = await createOutput(owner.cookie, { name: "pinned_out", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Pinning", [outputId]);
    const callId = await createCall(apiKey, assistantId);

    const pins = await database.db.select().from(callStructuredOutputPins)
      .where(eq(callStructuredOutputPins.callId, callId));
    expect(pins).toHaveLength(1);
    expect(pins[0]!.structuredOutputId).toBe(outputId);
    expect(pins[0]!.source).toBe("admission");
  });
});

describe("automatic extraction", () => {
  it("extracts, validates and stores a result for an ended Call", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "appointment_booked",
      description: "Whether the caller booked an appointment",
      schema: { type: "boolean", description: "true when an appointment was booked" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Extract", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [
      { role: "user", content: "Can I book Tuesday at ten?" },
      { role: "assistant", content: "Yes, that is booked for Tuesday at ten." },
    ]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const rows = await runsFor(callId);
    expect(rows).toHaveLength(1);
    const run = rows[0]!;
    expect(run.state).toBe("succeeded");
    expect(run.origin).toBe("automatic");
    expect(run.planKey).toBe(outputId);
    expect(run.outputName).toBe("appointment_booked");
    expect(run.resultStored).toBe(true);
    // The deterministic executor answers a boolean from the conversation, so this is a real
    // value derived from what was said rather than a constant.
    expect(run.result).toEqual({ value: true });
    expect(run.completedAt).not.toBeNull();
    expect(run.provider).toBe("openai");
    expect(run.model).toBeTruthy();
  });

  it("records token usage against the organization, keyed per attempt", async () => {
    const outputId = await createOutput(owner.cookie, { name: "usage_tracked", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Usage", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes please" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.promptTokens).toBeGreaterThan(0);
    expect(run!.completionTokens).toBeGreaterThan(0);

    const usage = await database.db.select().from(providerUsageEvents).where(and(
      eq(providerUsageEvents.orgId, owner.orgId),
      eq(providerUsageEvents.resourceKind, "structured_output_run"),
      eq(providerUsageEvents.resourceId, `${run!.id}:${run!.attempts}`),
    ));
    expect(usage).toHaveLength(1);
    expect(Number(usage[0]!.quantity)).toBe(run!.promptTokens! + run!.completionTokens!);
  });

  it("runs a regex output with no model, no tokens and no provider", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "order_id", type: "regex", regex: "ORD-\\d{4}", schema: { type: "string" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Regex", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [
      { role: "user", content: "My order is ORD-4471, can you check it?" },
    ]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("succeeded");
    expect(run!.result).toEqual({ value: "ORD-4471" });
    // A regex extraction makes no model call, and the database refuses to record one.
    expect(run!.provider).toBeNull();
    expect(run!.promptTokens).toBeNull();
  });

  it("takes a regex capture group in preference to the whole match", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "order_digits", type: "regex", regex: "ORD-(\\d{4})", schema: { type: "string" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Regex group", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "it is ORD-8899 thanks" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    expect((await runsFor(callId))[0]!.result).toEqual({ value: "8899" });
  });

  it("collects every match for an array schema", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "all_orders", type: "regex", regex: "/ORD-\\d{4}/g", schema: { type: "array", items: { type: "string" } },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Regex array", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "ORD-1111 and ORD-2222" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    expect((await runsFor(callId))[0]!.result).toEqual({ value: ["ORD-1111", "ORD-2222"] });
  });

  it("runs inline artifact-plan outputs alongside saved ones", async () => {
    const savedId = await createOutput(owner.cookie, { name: "saved_one", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Inline run", [savedId], [
      { name: "inline_one", type: "regex", regex: "ORD-\\d{4}", schema: { type: "string" } },
    ]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes, ORD-3333" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const rows = await runsFor(callId);
    expect(rows).toHaveLength(2);
    const inline = rows.find((row) => row.planKey === "inline:inline_one");
    expect(inline?.state).toBe("succeeded");
    expect(inline?.result).toEqual({ value: "ORD-3333" });
    expect(inline?.structuredOutputId).toBeNull();
    const saved = rows.find((row) => row.planKey === savedId);
    expect(saved?.state).toBe("succeeded");
  });
});

describe("conditions", () => {
  it("skips rather than fails, and records the condition without any call content", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "long_calls_only",
      schema: { type: "boolean" },
      conditions: [{ type: "minMessages", count: 6 }],
    });
    const assistantId = await publishedAssistant(owner.cookie, "Skip", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [
      { role: "user", content: "wrong number, sorry" },
      { role: "assistant", content: "No problem." },
    ]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("skipped");
    expect(run!.skippedCondition).toEqual({ type: "minMessages", count: 6 });
    expect(run!.failureCode).toBeNull();
    // A skip costs nothing: no value, no tokens.
    expect(run!.result).toBeNull();
    expect(run!.promptTokens).toBeNull();
    expect(JSON.stringify(run!.skippedCondition)).not.toContain("wrong number");
  });

  it("skips on an excluded ended reason", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "answered_only",
      schema: { type: "boolean" },
      conditions: [{ type: "endedReason", operator: "notOneOf", values: ["customer-did-not-answer"] }],
    });
    const assistantId = await publishedAssistant(owner.cookie, "Reason skip", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId, "customer-did-not-answer");
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("skipped");
    expect((run!.skippedCondition as Json).type).toBe("endedReason");
  });

  it("skips an empty conversation by the runtime default, and runs it when count is 0", async () => {
    const defaulted = await createOutput(owner.cookie, { name: "default_gate", schema: { type: "boolean" } });
    const always = await createOutput(owner.cookie, {
      name: "always_gate", schema: { type: "boolean" }, conditions: [{ type: "minMessages", count: 0 }],
    });
    const assistantId = await publishedAssistant(owner.cookie, "Empty call", [defaulted, always]);
    const callId = await createCall(apiKey, assistantId);
    // No conversation at all.
    await endCall(owner.orgId, callId);
    await drainWorker();

    const rows = await runsFor(callId);
    expect(rows.find((row) => row.planKey === defaulted)?.state).toBe("skipped");
    expect(rows.find((row) => row.planKey === always)?.state).toBe("succeeded");
  });
});

describe("failures", () => {
  async function outputWithDirective(name: string, directive: string) {
    return createOutput(owner.cookie, {
      name,
      schema: { type: "boolean" },
      model: {
        provider: "openai",
        messages: [
          { role: "system", content: `Extract {{structuredOutput.name}} __acalys_test:${directive}__` },
          { role: "user", content: "{{transcript}}" },
        ],
      },
    });
  }

  it("classifies a malformed reply rather than storing it", async () => {
    const outputId = await outputWithDirective("bad_json", "invalid_json");
    const assistantId = await publishedAssistant(owner.cookie, "Bad json", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("failed");
    expect(run!.failureCode).toBe("invalid_json");
    expect(run!.result).toBeNull();
    expect(run!.resultStored).toBe(false);
  });

  it("refuses a reply that does not satisfy the schema", async () => {
    const outputId = await outputWithDirective("mismatch", "schema_mismatch");
    const assistantId = await publishedAssistant(owner.cookie, "Mismatch", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("failed");
    expect(run!.failureCode).toBe("schema_validation_failed");
  });

  it("retries a transient provider failure and stops at the attempt budget", async () => {
    const outputId = await outputWithDirective("rate_limited", "rate_limited");
    const assistantId = await publishedAssistant(owner.cookie, "Rate limited", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId);

    await drainWorker(1);
    let [run] = await runsFor(callId);
    // Retryable: back to queued with a backoff rather than failed on the first attempt.
    expect(run!.state).toBe("queued");
    expect(run!.attempts).toBe(1);

    // Exhaust the budget, stepping the backoff forward rather than sleeping through it.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await database.db.execute(sql`
        UPDATE structured_output_runs SET next_eligible_at = clock_timestamp()
         WHERE call_id = ${callId} AND state = 'queued'
      `);
      await drainWorker(1);
    }

    [run] = await runsFor(callId);
    expect(run!.state).toBe("failed");
    expect(run!.failureCode).toBe("provider_rate_limited");
    expect(run!.attempts).toBe(run!.maxAttempts);
  });

  it("does not retry a deterministic failure", async () => {
    const outputId = await outputWithDirective("no_retry", "invalid_json");
    const assistantId = await publishedAssistant(owner.cookie, "No retry", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId);
    await drainWorker(1);

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("failed");
    // One claimed attempt, and the repair inside it -- never three trips for a reply that will
    // be malformed every time.
    expect(run!.attempts).toBe(1);
  });

  it("refuses a provider this deployment cannot execute, by name", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "anthropic_only", schema: { type: "boolean" }, model: { provider: "anthropic", model: "claude-sonnet-5" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Unsupported", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hello" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("failed");
    expect(run!.failureCode).toBe("unsupported_model");
    // Never silently remapped onto the provider that IS executable.
    expect(run!.provider).toBe("anthropic");
  });

  it("stops at an exhausted organization allowance without calling the provider", async () => {
    /**
     * The quota is checked BEFORE the request is built, so an organization that has spent its
     * allowance cannot spend more of it on extraction. Proven by the absence of token usage:
     * a run that reached the provider would have recorded some.
     */
    // A zero allowance, which the quota table documents as the way to stop an organization
    // entirely. It needs no seeded consumption, so the test asserts the CHECK rather than the
    // usage counter's own bookkeeping, which is proven in its own suite.
    await database.db.execute(sql`
      INSERT INTO organization_provider_quotas (org_id, provider_key, unit, window_kind, limit_quantity)
      VALUES (${owner.orgId}, 'openai', 'tokens', 'month', 0)
    `);

    try {
      const outputId = await createOutput(owner.cookie, { name: "over_budget", schema: { type: "boolean" } });
      const assistantId = await publishedAssistant(owner.cookie, "Over budget", [outputId]);
      const callId = await createCall(apiKey, assistantId);
      await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
      await endCall(owner.orgId, callId);
      await drainWorker();

      const [run] = await runsFor(callId);
      expect(run!.state).toBe("failed");
      expect(run!.failureCode).toBe("quota_exhausted");
      expect(run!.promptTokens).toBeNull();
      expect(run!.completionTokens).toBeNull();
    } finally {
      // Removed so the allowance does not leak into every test declared after this one.
      await database.db.execute(sql`
        DELETE FROM organization_provider_quotas WHERE org_id = ${owner.orgId} AND provider_key = 'openai'
      `);
    }
  });
});

describe("compliance", () => {
  it("computes but does not store a result while compliance mode is on", async () => {
    const outputId = await createOutput(owner.cookie, { name: "sensitive", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Compliance off-store", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "hipaa" },
    });
    await drainWorker();

    const [run] = await runsFor(callId);
    // The extraction RAN -- it succeeded, it cost tokens -- and the value was not persisted.
    expect(run!.state).toBe("succeeded");
    expect(run!.result).toBeNull();
    expect(run!.resultStored).toBe(false);
    expect(run!.resultSuppressedReason).toBe("compliance_mode");
    expect(run!.promptTokens).toBeGreaterThan(0);

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "off" },
    });
  });

  it("stores a result under compliance mode when the output opts in", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "non_phi", schema: { type: "boolean" }, compliancePlan: { forceStoreOnHipaaEnabled: true },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Compliance opt-in", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "hipaa" },
    });
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.state).toBe("succeeded");
    expect(run!.resultStored).toBe(true);
    expect(run!.result).toEqual({ value: true });

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "off" },
    });
  });
});

describe("reproducibility", () => {
  it("runs the revision the Call was admitted with, not the edited one", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "was_booked", description: "Was an appointment booked?", schema: { type: "boolean" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Reproducible", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes, booked" }]);

    const pinned = (await database.db.select().from(callStructuredOutputPins)
      .where(eq(callStructuredOutputPins.callId, callId)))[0]!;

    // The operator changes what the output MEANS while the Call is still live.
    const updated = await inject({
      method: "PATCH", url: `/dashboard/v1/structured-outputs/${outputId}`,
      headers: { cookie: owner.cookie },
      payload: { name: "was_paid", description: "Was payment collected?" },
    });
    expect(updated.statusCode).toBe(200);

    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    // The Call is still explained by the definition it actually ran.
    expect(run!.revisionId).toBe(pinned.revisionId);
    expect(run!.outputName).toBe("was_booked");
  });
});

describe("durability", () => {
  it("creates exactly one automatic run even if expansion happens twice", async () => {
    const outputId = await createOutput(owner.cookie, { name: "once_only", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Once", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    // Force a second expansion of the same Call, as a crashed-and-recovered worker would.
    await database.db.execute(sql`
      UPDATE call_structured_output_analyses
         SET state = 'pending', completed_at = NULL, next_eligible_at = clock_timestamp()
       WHERE call_id = ${callId}
    `);
    await drainWorker();

    expect(await runsFor(callId)).toHaveLength(1);
  });

  it("recovers a run whose worker died, without duplicating its result", async () => {
    const outputId = await createOutput(owner.cookie, { name: "recovered", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Recovery", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);

    // Expand, then simulate a worker that claimed the run and vanished.
    await expandOnly();
    await database.db.execute(sql`
      UPDATE structured_output_runs
         SET state = 'running', attempts = 1, worker_id = 'dead-worker',
             lease_token_hash = repeat('a', 64),
             lease_expires_at = clock_timestamp() - interval '1 minute'
       WHERE call_id = ${callId}
    `);

    const recovered = await runs.recoverExpired();
    expect(recovered.runs).toBe(1);
    let [run] = await runsFor(callId);
    expect(run!.state).toBe("queued");
    expect(run!.workerId).toBeNull();

    await database.db.execute(sql`
      UPDATE structured_output_runs SET next_eligible_at = clock_timestamp()
       WHERE call_id = ${callId} AND state = 'queued'
    `);
    await drainWorker();

    const rows = await runsFor(callId);
    expect(rows).toHaveLength(1);
    [run] = rows;
    expect(run!.state).toBe("succeeded");
  });

  it("refuses to rewrite a completed run, so history cannot be edited", async () => {
    const outputId = await createOutput(owner.cookie, { name: "immutable_run", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Immutable", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    let message = "";
    try {
      await database.db.execute(sql`
        UPDATE structured_output_runs SET result = '{"value": "tampered"}'::jsonb WHERE call_id = ${callId}
      `);
    } catch (error) {
      let current: unknown = error;
      while (current instanceof Error) {
        message += ` ${current.message}`;
        current = (current as { cause?: unknown }).cause;
      }
    }
    expect(message).toContain("immutable");
  });

  it("refuses a stale lease holder's write", async () => {
    const outputId = await createOutput(owner.cookie, { name: "fenced", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Fenced", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);
    await expandOnly();

    const claimed = await runs.claimRuns("worker-a", { limit: 5, perOrg: 5, leaseMs: 60_000 });
    const mine = claimed.find((entry) => entry.run.callId === callId);
    expect(mine).toBeDefined();

    // A second worker takes the run over after the first one's lease is expired.
    await database.db.execute(sql`
      UPDATE structured_output_runs SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE id = ${mine!.run.id}
    `);
    await runs.recoverExpired();
    await database.db.execute(sql`
      UPDATE structured_output_runs SET next_eligible_at = clock_timestamp() WHERE id = ${mine!.run.id}
    `);
    const second = await runs.claimRuns("worker-b", { limit: 5, perOrg: 5, leaseMs: 60_000 });
    expect(second.some((entry) => entry.run.id === mine!.run.id)).toBe(true);

    // The first worker coming back must not be able to write its result.
    // The message names the ownership failure; the point is that the write is refused.
    await expect(runs.executeClaimed(mine!)).rejects.toThrow(/lease|claimed by another worker/i);
  });
});

describe("fairness", () => {
  it("does not let one organization's backlog starve another", async () => {
    const busy = await signup("busy@example.com", "Busy Org");
    const quiet = await signup("quiet@example.com", "Quiet Org");
    const busyKey = await apiKeyFor(busy.cookie);
    const quietKey = await apiKeyFor(quiet.cookie);

    const busyOutput = await createOutput(busy.cookie, { name: "busy_out", schema: { type: "boolean" } });
    const quietOutput = await createOutput(quiet.cookie, { name: "quiet_out", schema: { type: "boolean" } });
    const busyAssistant = await publishedAssistant(busy.cookie, "Busy", [busyOutput]);
    const quietAssistant = await publishedAssistant(quiet.cookie, "Quiet", [quietOutput]);

    // The busy organization ends a batch of calls first, so its runs are strictly older.
    const busyCalls: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const callId = await createCall(busyKey, busyAssistant);
      await seedConversation(busy.orgId, callId, [{ role: "user", content: "yes" }]);
      await endCall(busy.orgId, callId);
      busyCalls.push(callId);
    }
    const quietCall = await createCall(quietKey, quietAssistant);
    await seedConversation(quiet.orgId, quietCall, [{ role: "user", content: "yes" }]);
    await endCall(quiet.orgId, quietCall);

    // Expand everything, then claim ONE bounded batch without executing any of it.
    await expandOnly();
    const claimed = await runs.claimRuns("fairness-worker", { limit: 4, perOrg: 3, leaseMs: 60_000 });

    const orgs = new Set(claimed.map((entry) => entry.run.orgId));
    // The quiet organization's single run is in the first batch despite being newest and
    // outnumbered eight to one. Strict oldest-first ordering would have excluded it.
    expect(orgs.has(quiet.orgId)).toBe(true);
    expect(claimed.filter((entry) => entry.run.orgId === busy.orgId).length).toBeLessThanOrEqual(3);
  });
});

describe("privacy", () => {
  it("keeps extracted content out of the analysis and run records that are not the result", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "pii_check", type: "regex", regex: "[\\w.]+@[\\w.]+\\.com", schema: { type: "string" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "PII", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [
      { role: "user", content: "my email is dana.private@example.com and my code is 4417" },
    ]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const [run] = await runsFor(callId);
    expect(run!.result).toEqual({ value: "dana.private@example.com" });

    // The value lives in exactly one column. Nothing else about the run quotes the conversation.
    const { result: _value, ...rest } = run!;
    expect(JSON.stringify(rest)).not.toContain("dana.private");
    expect(JSON.stringify(rest)).not.toContain("4417");

    const [analysis] = await database.db.select().from(callStructuredOutputAnalyses)
      .where(eq(callStructuredOutputAnalyses.callId, callId));
    expect(JSON.stringify(analysis)).not.toContain("dana.private");
  });
});

describe("database invariants", () => {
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

  it("refuses a skipped run that carries a value or a cost", async () => {
    const message = await rejection(`
      INSERT INTO structured_output_runs
        (id, org_id, call_id, revision_id, plan_key, origin, state, output_name, output_type,
         skipped_condition, result, result_stored, completed_at)
      SELECT '${newId("structuredOutputRun")}', r.org_id, r.call_id, r.revision_id, 'bad', 'manual_rerun',
             'skipped', r.output_name, r.output_type, '{"type":"minMessages","count":1}'::jsonb,
             '{"value": "extracted"}'::jsonb, true, now()
        FROM structured_output_runs r LIMIT 1
    `);
    expect(message).toMatch(/structured_output_runs_(skipped_is_costless|result_shape)_chk/);
  });

  it("refuses a preview run that stores a value", async () => {
    const message = await rejection(`
      INSERT INTO structured_output_runs
        (id, org_id, call_id, revision_id, plan_key, origin, state, output_name, output_type,
         result, result_stored, completed_at)
      SELECT '${newId("structuredOutputRun")}', r.org_id, r.call_id, r.revision_id, 'preview-bad', 'preview',
             'succeeded', r.output_name, r.output_type, '{"value": "extracted"}'::jsonb, true, now()
        FROM structured_output_runs r LIMIT 1
    `);
    expect(message).toContain("structured_output_runs_preview_is_transient_chk");
  });

  it("refuses a regex run that reports model usage", async () => {
    const message = await rejection(`
      INSERT INTO structured_output_runs
        (id, org_id, call_id, revision_id, plan_key, origin, state, output_name, output_type,
         provider, prompt_tokens, completed_at, failure_code)
      SELECT '${newId("structuredOutputRun")}', r.org_id, r.call_id, r.revision_id, 'regex-bad', 'manual_rerun',
             'failed', r.output_name, 'regex', 'openai', 10, now(), 'extraction_failed'
        FROM structured_output_runs r LIMIT 1
    `);
    expect(message).toContain("structured_output_runs_regex_is_modelless_chk");
  });

  it("refuses a second automatic run for the same call and plan entry", async () => {
    const message = await rejection(`
      INSERT INTO structured_output_runs
        (id, org_id, call_id, revision_id, plan_key, origin, state, output_name, output_type)
      SELECT '${newId("structuredOutputRun")}', r.org_id, r.call_id, r.revision_id, r.plan_key, 'automatic',
             'queued', r.output_name, r.output_type
        FROM structured_output_runs r WHERE r.origin = 'automatic' LIMIT 1
    `);
    expect(message).toContain("structured_output_runs_automatic_uidx");
  });

  it("refuses a pin being rewritten", async () => {
    const message = await rejection(`UPDATE call_structured_output_pins SET source = 'call_end'`);
    expect(message).toContain("immutable");
  });
});
