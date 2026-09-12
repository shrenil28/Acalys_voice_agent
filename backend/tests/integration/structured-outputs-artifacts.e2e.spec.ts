import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callArtifacts,
  callArtifactMessages,
  outboxEvents,
  structuredOutputRuns,
} from "../../src/common/db/schema.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { StructuredOutputRunService } from "../../src/modules/structured-outputs/structured-output-run.service.js";
import { StructuredOutputWorkerConsumer } from "../../src/modules/structured-outputs/structured-output-worker.consumer.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Structured Outputs, checkpoint 4: what a finished Call SHOWS, and running one again.
 *
 * The Call artifact, preview (which must never write), and rerun (which must replace exactly
 * one entry and leave the rest alone).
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
    payload: {
      name: "artifacts",
      scopes: ["call:read", "call:write", "assistant:read", "structured_output:read", "structured_output:write"],
    },
  });
  return json(created).token as string;
}

async function createOutput(cookie: string, payload: Json) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/structured-outputs", headers: { cookie }, payload,
  });
  expect(created.statusCode, created.body).toBe(201);
  return json(created).id as string;
}

async function publishedAssistant(cookie: string, name: string, structuredOutputIds: string[]) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  const assistantId = json(created).id as string;
  if (structuredOutputIds.length > 0) {
    await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
      payload: { artifactPlan: { structuredOutputIds } },
    });
  }
  const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistantId;
}

async function createCall(apiKey: string, assistantId: string) {
  const created = await inject({
    method: "POST", url: "/call",
    headers: { authorization: `Bearer ${apiKey}`, "idempotency-key": `call-${Math.random()}` },
    payload: { transport: { type: "web" }, assistantId },
  });
  expect(created.statusCode, created.body).toBe(201);
  return json(created).id as string;
}

async function seedConversation(orgId: string, callId: string, turns: Array<{ role: "user" | "assistant"; content: string }>) {
  const artifactId = `${callId}-transcript`;
  await database.db.insert(callArtifacts).values({
    id: artifactId, orgId, callId, kind: "transcript", state: "pending", desiredCapture: true,
  }).onConflictDoNothing();
  let sequence = 0;
  for (const turn of turns) {
    sequence += 1;
    await database.db.insert(callArtifactMessages).values({
      id: `${callId}-m${sequence}`, orgId, callId, artifactId,
      executionAttempt: 1, sequence, role: turn.role, content: turn.content,
      speakerLabel: turn.role === "user" ? "User" : "AI", msFromStart: sequence * 1000,
    });
  }
}

async function endCall(orgId: string, callId: string) {
  await calls.transition(orgId, callId, "ended", { actorType: "system", reason: "test", endedReason: "customer-ended-call" });
}

async function drainWorker(passes = 4) {
  for (let pass = 0; pass < passes; pass += 1) await worker.tick();
}

let owner: { cookie: string; orgId: string };
let apiKey: string;
let other: { cookie: string; orgId: string };

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  runs = app.get(StructuredOutputRunService);
  worker = new StructuredOutputWorkerConsumer(runs);
  calls = app.get(CallService);
  owner = await signup("artifacts@example.com", "Artifacts Org");
  apiKey = await apiKeyFor(owner.cookie);
  other = await signup("artifacts-other@example.com", "Other Artifacts Org");
}, 180_000);

afterAll(async () => {
  await app?.close();
});

describe("the Call artifact", () => {
  it("carries succeeded, skipped and failed outputs in separate maps", async () => {
    const succeeded = await createOutput(owner.cookie, { name: "booked", schema: { type: "boolean" } });
    const skipped = await createOutput(owner.cookie, {
      name: "long_only", schema: { type: "boolean" }, conditions: [{ type: "minMessages", count: 50 }],
    });
    const failed = await createOutput(owner.cookie, {
      name: "broken", schema: { type: "boolean" },
      model: {
        provider: "openai",
        messages: [
          { role: "system", content: "Extract {{structuredOutput.name}} __acalys_test:invalid_json__" },
          { role: "user", content: "{{transcript}}" },
        ],
      },
    });
    const assistantId = await publishedAssistant(owner.cookie, "Artifact", [succeeded, skipped, failed]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes, booked" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const call = await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(call.statusCode).toBe(200);
    const artifact = json(call).artifact;

    expect(artifact.structuredOutputs[succeeded]).toEqual({ name: "booked", result: true });
    expect(artifact.skippedStructuredOutputs[skipped]).toMatchObject({
      name: "long_only",
      unmetCondition: { type: "minMessages", count: 50 },
    });
    // A skip explains itself, and never as a failure.
    expect(artifact.skippedStructuredOutputs[skipped].reason).toContain("Skipped");
    expect(artifact.failedStructuredOutputs[failed]).toMatchObject({ name: "broken", failureCode: "invalid_json" });
    expect(artifact.structuredOutputsLastUpdatedAt).toBeTruthy();

    // Each output appears in exactly one map.
    expect(artifact.structuredOutputs[skipped]).toBeUndefined();
    expect(artifact.structuredOutputs[failed]).toBeUndefined();
  });

  it("omits the maps entirely for a Call that was never configured to extract anything", async () => {
    const assistantId = await publishedAssistant(owner.cookie, "No outputs", []);
    const callId = await createCall(apiKey, assistantId);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const call = await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    });
    // Not an empty object: "nothing was configured" and "extraction found nothing" are
    // different claims, and an empty map would make the second one.
    expect(json(call).artifact?.structuredOutputs).toBeUndefined();
  });

  it("does not publish a value the organization's compliance mode declined to store", async () => {
    const outputId = await createOutput(owner.cookie, { name: "private_value", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Compliance artifact", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "hipaa" },
    });
    await drainWorker();

    const call = await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    });
    // The run succeeded, and the artifact reports no value -- rather than `result: null`, which
    // would claim the conversation established nothing.
    expect(json(call).artifact?.structuredOutputs?.[outputId]).toBeUndefined();

    await inject({
      method: "PATCH", url: "/dashboard/v1/organization/compliance",
      headers: { cookie: owner.cookie }, payload: { mode: "off" },
    });
  });

  it("emits one completion event per Call, not one per output", async () => {
    const first = await createOutput(owner.cookie, { name: "one", schema: { type: "boolean" } });
    const second = await createOutput(owner.cookie, { name: "two", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Event", [first, second]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const events = await database.db.select().from(outboxEvents).where(and(
      eq(outboxEvents.aggregateId, callId),
      eq(outboxEvents.eventType, "call.structured_outputs.completed"),
    ));
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ callId, succeeded: 2, skipped: 0, failed: 0 });
    // Identifiers and counts only: an extracted value must not live in a replayable payload.
    expect(JSON.stringify(events[0]!.payload)).not.toContain("result");
  });
});

describe("preview", () => {
  it("returns a result and writes absolutely nothing", async () => {
    const outputId = await createOutput(owner.cookie, { name: "preview_me", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Preview", []);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes, booked" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const before = await database.db.select().from(structuredOutputRuns)
      .where(eq(structuredOutputRuns.callId, callId));

    const preview = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { previewEnabled: true, structuredOutputId: outputId, callIds: [callId] },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(json(preview)[outputId]).toEqual({ name: "preview_me", result: true });

    // No run row, and the Call's artifact is exactly as it was.
    const after = await database.db.select().from(structuredOutputRuns)
      .where(eq(structuredOutputRuns.callId, callId));
    expect(after).toHaveLength(before.length);

    const call = await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(json(call).artifact?.structuredOutputs?.[outputId]).toBeUndefined();
  });

  it("reports a gated preview as skipped rather than as a result", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "gated_preview", schema: { type: "boolean" }, conditions: [{ type: "minMessages", count: 99 }],
    });
    const assistantId = await publishedAssistant(owner.cookie, "Preview skip", []);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "hi" }]);
    await endCall(owner.orgId, callId);

    const preview = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { previewEnabled: true, structuredOutputId: outputId, callIds: [callId] },
    });
    expect(preview.statusCode).toBe(200);
    expect(json(preview).skipped[outputId]).toMatchObject({ name: "gated_preview" });
    expect(json(preview)[outputId]).toBeUndefined();
  });

  it("previews a transient definition without creating a saved one", async () => {
    const assistantId = await publishedAssistant(owner.cookie, "Transient preview", []);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "order ORD-7788 please" }]);
    await endCall(owner.orgId, callId);

    const preview = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        previewEnabled: true,
        structuredOutput: { name: "transient_order", type: "regex", regex: "ORD-\\d{4}", schema: { type: "string" } },
        callIds: [callId],
      },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(json(preview)["inline:transient_order"]).toEqual({ name: "transient_order", result: "ORD-7788" });

    const list = await inject({ method: "GET", url: "/dashboard/v1/structured-outputs", headers: { cookie: owner.cookie } });
    expect(json(list).results.some((row: Json) => row.name === "transient_order")).toBe(false);
  });

  it("refuses a preview against another organization's call", async () => {
    const outputId = await createOutput(owner.cookie, { name: "cross_preview", schema: { type: "boolean" } });
    const otherKey = await apiKeyFor(other.cookie);
    const otherAssistant = await publishedAssistant(other.cookie, "Theirs", []);
    const theirCall = await createCall(otherKey, otherAssistant);

    const preview = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { previewEnabled: true, structuredOutputId: outputId, callIds: [theirCall] },
    });
    expect([404, 422]).toContain(preview.statusCode);
  });

  it("refuses a preview of more than one call", async () => {
    const outputId = await createOutput(owner.cookie, { name: "multi_preview", schema: { type: "boolean" } });
    const response = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { previewEnabled: true, structuredOutputId: outputId, callIds: ["call_a", "call_b"] },
    });
    expect(response.statusCode).toBe(422);
  });
});

describe("rerun", () => {
  it("replaces that output's entry and leaves the Call's other outputs untouched", async () => {
    const rerunTarget = await createOutput(owner.cookie, {
      name: "rerun_target", type: "regex", regex: "ORD-\\d{4}", schema: { type: "string" },
    });
    const neighbour = await createOutput(owner.cookie, { name: "neighbour", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Rerun", [rerunTarget, neighbour]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes, ORD-1234 booked" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    const before = json(await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    })).artifact;
    expect(before.structuredOutputs[rerunTarget].result).toBe("ORD-1234");
    expect(before.structuredOutputs[neighbour].result).toBe(true);

    // The definition changes, then the customer reruns it against the historical Call.
    await inject({
      method: "PATCH", url: `/structured-output/${rerunTarget}`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { regex: "ORD-(\\d{2})" },
    });
    const rerun = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { structuredOutputId: rerunTarget, callIds: [callId] },
    });
    expect(rerun.statusCode, rerun.body).toBe(200);
    expect(json(rerun).scheduledRunCount).toBe(1);
    // Asynchronous: the response carries no results, only an acknowledgement.
    expect(json(rerun)[rerunTarget]).toBeUndefined();
    await drainWorker();

    const after = json(await inject({
      method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
    })).artifact;
    // The rerun definition is the CURRENT one, so the new value reflects the edit...
    expect(after.structuredOutputs[rerunTarget].result).toBe("12");
    // ...and the neighbouring output is exactly as it was.
    expect(after.structuredOutputs[neighbour]).toEqual(before.structuredOutputs[neighbour]);
  });

  it("keeps the original run in history rather than rewriting it", async () => {
    const outputId = await createOutput(owner.cookie, {
      name: "history_kept", type: "regex", regex: "ORD-\\d{4}", schema: { type: "string" },
    });
    const assistantId = await publishedAssistant(owner.cookie, "History", [outputId]);
    const callId = await createCall(apiKey, assistantId);
    await seedConversation(owner.orgId, callId, [{ role: "user", content: "ORD-5555" }]);
    await endCall(owner.orgId, callId);
    await drainWorker();

    await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { structuredOutputId: outputId, callIds: [callId] },
    });
    await drainWorker();

    const rows = await database.db.select().from(structuredOutputRuns)
      .where(eq(structuredOutputRuns.callId, callId));
    // Two runs: the automatic one and the rerun. Neither overwrote the other.
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.origin === "automatic")).toHaveLength(1);
    expect(rows.filter((row) => row.origin === "manual_rerun")).toHaveLength(1);
  });

  it("schedules a batch across many calls", async () => {
    const outputId = await createOutput(owner.cookie, { name: "batch", schema: { type: "boolean" } });
    const assistantId = await publishedAssistant(owner.cookie, "Batch", []);
    const callIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const callId = await createCall(apiKey, assistantId);
      await seedConversation(owner.orgId, callId, [{ role: "user", content: "yes" }]);
      await endCall(owner.orgId, callId);
      callIds.push(callId);
    }

    const rerun = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { structuredOutputId: outputId, callIds },
    });
    expect(rerun.statusCode).toBe(200);
    expect(json(rerun).scheduledRunCount).toBe(5);

    await drainWorker(8);
    for (const callId of callIds) {
      const call = await inject({
        method: "GET", url: `/call/${callId}`, headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(json(call).artifact.structuredOutputs[outputId]).toEqual({ name: "batch", result: true });
    }
  });

  it("refuses more calls than the documented batch limit", async () => {
    const outputId = await createOutput(owner.cookie, { name: "too_many", schema: { type: "boolean" } });
    const response = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        structuredOutputId: outputId,
        callIds: Array.from({ length: 101 }, (_value, index) => `call_${index}`),
      },
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses a rerun naming another organization's call", async () => {
    const outputId = await createOutput(owner.cookie, { name: "cross_rerun", schema: { type: "boolean" } });
    const otherKey = await apiKeyFor(other.cookie);
    const otherAssistant = await publishedAssistant(other.cookie, "Theirs 2", []);
    const theirCall = await createCall(otherKey, otherAssistant);

    const response = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { structuredOutputId: outputId, callIds: [theirCall] },
    });
    expect(response.statusCode).toBe(422);

    const leaked = await database.db.execute(sql`
      SELECT count(*)::int AS count FROM structured_output_runs WHERE call_id = ${theirCall}
    `);
    expect((leaked as unknown as Array<{ count: number }>)[0]!.count).toBe(0);
  });

  it("refuses both a saved id and a transient definition at once", async () => {
    const outputId = await createOutput(owner.cookie, { name: "ambiguous", schema: { type: "boolean" } });
    const response = await inject({
      method: "POST", url: "/structured-output/run",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        structuredOutputId: outputId,
        structuredOutput: { name: "also_this", schema: { type: "boolean" } },
        callIds: ["call_x"],
      },
    });
    expect(response.statusCode).toBe(422);
  });
});
