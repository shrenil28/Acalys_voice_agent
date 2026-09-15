import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifactLogEvents, callRuntimeResolutions, toolExecutions } from "../../src/common/db/schema.js";
import type { AsyncToolAcceptance } from "../../src/modules/runtime/async-tool-execution.js";
import { DETACHED_LOG_EXECUTION_ATTEMPT } from "../../src/modules/runtime/logging/call-artifact-log-events.js";
import { LogCaptureService } from "../../src/modules/runtime/logging/log-capture.service.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import { TOOL_EXECUTION_HTTP_CLIENT, ToolExecutionService } from "../../src/modules/runtime/tool-execution.service.js";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Durable async Function Tool execution (Function Tool parity P2).
 *
 * Owner decision: once Acalys tells the model an async action was accepted, ending the Call cannot
 * revoke that acceptance. What is held here is that promise against the real database: the
 * execution is persisted before anyone is told, dispatched exactly once within its budget by
 * whichever worker claims it, finished with its request purged and its outcome in the Call log --
 * and a worker that vanishes never causes a second send.
 *
 * The transport is replaced, never the executor: the pinned client refuses every local address,
 * which is correct, so a fake records what would have left and returns what the test chooses.
 */

const PASSWORD = "correct-horse-battery-staple";
const TOOL_URL = "https://tools.example.com/async-quotation";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("durable async Tool executions", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: ToolExecutionService;
  let logs: LogCaptureService;
  let cookie = "";
  let orgId = "";
  const sent: RuntimeHttpToolRequest[] = [];
  let respond: (input: RuntimeHttpToolRequest) => RuntimeHttpToolResult = () => ({ outcome: "error", reason: "not configured" });

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function publishedTool(name: string, fn: Record<string, unknown>, root: Record<string, unknown> = {}) {
    const created = await inject({ method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" } });
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);
    const configured = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { ...root, fn: { requestUrl: TOOL_URL, httpMethod: "POST", ...fn } },
    });
    expect(configured.statusCode, configured.body).toBe(200);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(published.statusCode, published.body).toBe(200);
    const versions = json<any[]>(await inject({ method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie } }));
    const current = versions.find((version) => version.current) ?? versions.at(-1);
    return { id: tool.id as string, versionId: current!.id as string };
  }

  /** A published Assistant bound to `toolIds`, and a web Call that admits it. */
  async function callUsing(toolIds: string[], assistantName: string) {
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: assistantName } });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    const bindings = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`, headers: { cookie } });
    const replaced = await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`,
      headers: { cookie, "if-match": bindings.headers.etag as string },
      payload: { bindings: toolIds.map((toolId) => ({ toolId, versionMode: "latest", toolVersionId: null })) },
    });
    expect(replaced.statusCode).toBe(200);
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie } });
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(call.statusCode).toBe(201);
    const callId = json<any>(call).id as string;
    const [resolution] = await db.db.select({ assistantVersionId: callRuntimeResolutions.assistantVersionId })
      .from(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, callId));
    return { callId, assistantVersionId: resolution!.assistantVersionId };
  }

  function acceptance(
    tool: { id: string; versionId: string },
    toolCallId: string,
    assistantVersionId: string,
    overrides: Partial<AsyncToolAcceptance> = {},
  ): AsyncToolAcceptance {
    return {
      toolId: tool.id,
      toolVersionId: tool.versionId,
      toolName: "send_quotation",
      toolCallId,
      timeoutSeconds: 120,
      request: {
        version: 1,
        arguments: { orderId: "SYNTHETIC-ORDER-81", channel: "voice" },
        sections: {},
        identity: { callType: "web", assistant: { id: null, name: "Async Assistant", versionId: assistantVersionId } },
      },
      ...overrides,
    };
  }

  const context = (callId: string, assistantVersionId: string) =>
    ({ orgId, callId, loggingEnabled: true, memberName: null, assistantVersionId });

  const readRow = async (id: string) =>
    (await db.db.select().from(toolExecutions).where(eq(toolExecutions.id, id)))[0]!;

  const detachedEvents = (callId: string) => db.db.select().from(callArtifactLogEvents).where(and(
    eq(callArtifactLogEvents.callId, callId),
    eq(callArtifactLogEvents.executionAttempt, DETACHED_LOG_EXECUTION_ATTEMPT),
  ));

  let tool: { id: string; versionId: string };
  let admitted: { callId: string; assistantVersionId: string };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationAppWith([{
      token: TOOL_EXECUTION_HTTP_CLIENT,
      value: { send: async (input: RuntimeHttpToolRequest) => { sent.push(input); return respond(input); } },
    }]);
    db = app.get(Database);
    executions = app.get(ToolExecutionService);
    logs = app.get(LogCaptureService);
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "tool-executions@example.com", password: PASSWORD, organizationName: "Tool Executions Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;

    tool = await publishedTool("send_quotation", { serverUrl: TOOL_URL, protocol: "tool-call-envelope", timeoutSec: 120 }, { async: true });
    admitted = await callUsing([tool.id], "Async Assistant");
    await logs.ensureArtifact({
      orgId, callId: admitted.callId,
      plan: { enabled: true, evidence: { source: "admitted_assistant_version", assistantVersionId: admitted.assistantVersionId } },
    });
  });

  afterAll(async () => {
    await app?.close();
  });

  it("persists the execution before anyone is told, encrypted, with the deadline set by the database", async () => {
    const accepted = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_accept", admitted.assistantVersionId));
    expect(accepted.ok).toBe(true);
    const row = await readRow((accepted as { executionId: string }).executionId);
    expect(row).toMatchObject({ state: "accepted", attempts: 0, loggingEnabled: true, toolCallId: "tc_accept" });
    expect(row.requestCiphertext).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain("SYNTHETIC-ORDER-81");
    expect(row.deadlineAt.getTime() - row.acceptedAt.getTime()).toBe(120_000);

    // A repeated model call id is the same execution, never a second one.
    const again = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_accept", admitted.assistantVersionId));
    expect(again).toEqual(accepted);
    const rows = await db.db.select().from(toolExecutions).where(and(eq(toolExecutions.callId, admitted.callId), eq(toolExecutions.toolCallId, "tc_accept")));
    expect(rows).toHaveLength(1);
  });

  it("dispatches exactly once within the budget, purges the request, and records the outcome in the Call log", async () => {
    const accepted = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_dispatch", admitted.assistantVersionId));
    const executionId = (accepted as { executionId: string }).executionId;
    respond = () => ({ outcome: "ok", statusCode: 200, body: JSON.stringify({ results: [{ toolCallId: "tc_dispatch", result: "sent" }] }), truncated: false });
    sent.length = 0;

    const claimed = (await executions.claim("it-worker-1", { limit: 20, leaseMs: 60_000 })).filter((entry) => entry.row.id === executionId);
    expect(claimed).toHaveLength(1);
    await executions.execute(claimed[0]!);

    const request = sent.find((entry) => entry.body?.includes("tc_dispatch"))!;
    expect(request).toMatchObject({ url: TOOL_URL, method: "POST", maxTimeoutMs: 300_000 });
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(request.timeoutMs).toBeLessThanOrEqual(120_000);
    expect(request.headers["idempotency-key"]).toMatch(/^acalys_tool_[0-9a-f]{64}$/);
    expect(JSON.parse(request.body!).toolCalls[0].arguments).toEqual({ orderId: "SYNTHETIC-ORDER-81", channel: "voice" });

    const row = await readRow(executionId);
    expect(row).toMatchObject({ state: "succeeded", outcomeCode: "delivered", statusCode: 200, attempts: 1, workerId: null, leaseTokenHash: null });
    expect(row.requestCiphertext).toBeNull();
    expect(row.dispatchedAt).not.toBeNull();
    expect(row.completedAt).not.toBeNull();

    const events = (await detachedEvents(admitted.callId)).filter((event) => event.logicalEventKey.startsWith("tool.call:tc_dispatch"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "tool.execution.completed", outcome: "success", logicalEventKey: "tool.call:tc_dispatch:completed" });
    expect(events[0]!.payload).toEqual({ toolName: "send_quotation" });

    // Finished work is never claimed again.
    expect((await executions.claim("it-worker-2", { limit: 20, leaseMs: 60_000 })).some((entry) => entry.row.id === executionId)).toBe(false);
  });

  it("logs nothing about an execution accepted while the active member had logging off", async () => {
    const accepted = await executions.accept(
      { ...context(admitted.callId, admitted.assistantVersionId), loggingEnabled: false },
      acceptance(tool, "tc_private", admitted.assistantVersionId),
    );
    const id = (accepted as { executionId: string }).executionId;
    respond = () => ({ outcome: "ok", statusCode: 200, body: JSON.stringify({ results: [{ toolCallId: "tc_private", result: "sent" }] }), truncated: false });
    for (const claimed of (await executions.claim("it-worker-private", { limit: 20, leaseMs: 60_000 })).filter((entry) => entry.row.id === id)) {
      await executions.execute(claimed);
    }
    expect(await readRow(id)).toMatchObject({ state: "succeeded", loggingEnabled: false });
    // The decision made at acceptance governs: not even the fact that it finished is recorded.
    expect((await detachedEvents(admitted.callId)).some((event) => event.logicalEventKey.startsWith("tool.call:tc_private"))).toBe(false);
  });

  it("records a spent budget as timed out and an error status as failed", async () => {
    const timedOut = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_timeout", admitted.assistantVersionId));
    const failed = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_503", admitted.assistantVersionId));
    respond = (input) => input.body?.includes("tc_timeout")
      ? { outcome: "error", reason: "transport error (Error)", timedOut: true }
      : { outcome: "ok", statusCode: 503, body: "unavailable", truncated: false };

    for (const claimed of await executions.claim("it-worker-3", { limit: 20, leaseMs: 60_000 })) {
      await executions.execute(claimed);
    }
    expect(await readRow((timedOut as { executionId: string }).executionId))
      .toMatchObject({ state: "timed_out", outcomeCode: "deadline_exceeded", requestCiphertext: null });
    expect(await readRow((failed as { executionId: string }).executionId))
      .toMatchObject({ state: "failed", outcomeCode: "http_status", statusCode: 503, requestCiphertext: null });

    const events = await detachedEvents(admitted.callId);
    expect(events.find((event) => event.logicalEventKey === "tool.call:tc_timeout:timed_out"))
      .toMatchObject({ eventType: "tool.execution.timed_out", outcome: "failed", errorCode: "deadline_exceeded" });
    expect(events.find((event) => event.logicalEventKey === "tool.call:tc_503:failed"))
      .toMatchObject({ eventType: "tool.execution.failed", outcome: "failed", errorCode: "http_status" });
  });

  it("never sends twice after a worker vanished mid-dispatch, and releases work nothing was sent for", async () => {
    const unsent = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_unsent", admitted.assistantVersionId));
    const midFlight = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_midflight", admitted.assistantVersionId));
    const unsentId = (unsent as { executionId: string }).executionId;
    const midFlightId = (midFlight as { executionId: string }).executionId;
    await executions.claim("it-worker-vanishing", { limit: 20, leaseMs: 60_000 });

    // One worker died before dispatching; the other died after its dispatch began.
    await db.db.execute(sql`UPDATE tool_executions SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${unsentId}`);
    await db.db.execute(sql`
      UPDATE tool_executions
         SET dispatched_at = clock_timestamp() - interval '2 seconds', attempts = 1,
             lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE id = ${midFlightId}
    `);
    const sentBefore = sent.length;

    const recovered = await executions.recoverExpired();
    expect(recovered.released).toBeGreaterThanOrEqual(1);
    expect(recovered.lost).toBeGreaterThanOrEqual(1);
    expect(await readRow(unsentId)).toMatchObject({ state: "accepted", workerId: null, dispatchedAt: null });
    expect(await readRow(midFlightId)).toMatchObject({ state: "failed", outcomeCode: "executor_lost", requestCiphertext: null });
    // Recovery itself sends nothing; the lost execution is never sent again.
    expect(sent.length).toBe(sentBefore);
    expect((await executions.claim("it-worker-4", { limit: 20, leaseMs: 60_000 })).map((entry) => entry.row.id)).not.toContain(midFlightId);
  });

  it("times out accepted work whose budget ran out before any worker reached it, without sending", async () => {
    const accepted = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_overdue", admitted.assistantVersionId));
    const id = (accepted as { executionId: string }).executionId;
    await db.db.execute(sql`
      UPDATE tool_executions SET accepted_at = now() - interval '10 minutes', deadline_at = now() - interval '9 minutes'
       WHERE id = ${id}
    `);
    const sentBefore = sent.length;
    expect((await executions.claim("it-worker-5", { limit: 20, leaseMs: 60_000 })).map((entry) => entry.row.id)).not.toContain(id);
    expect(await executions.expireOverdue()).toBeGreaterThanOrEqual(1);
    expect(await readRow(id)).toMatchObject({ state: "timed_out", outcomeCode: "deadline_exceeded", requestCiphertext: null });
    expect(sent.length).toBe(sentBefore);
  });

  it("refuses to dispatch a Tool the Call does not resolve", async () => {
    // A published Tool this Call was never admitted with.
    const stranger = await publishedTool("not_admitted", { serverUrl: TOOL_URL, protocol: "tool-call-envelope", timeoutSec: 60 }, { async: true });
    const accepted = await executions.accept(
      context(admitted.callId, admitted.assistantVersionId),
      acceptance(stranger, "tc_stranger", admitted.assistantVersionId, { toolName: "not_admitted" }),
    );
    const id = (accepted as { executionId: string }).executionId;
    const sentBefore = sent.length;
    for (const claimed of (await executions.claim("it-worker-6", { limit: 20, leaseMs: 60_000 })).filter((entry) => entry.row.id === id)) {
      await executions.execute(claimed);
    }
    expect(await readRow(id)).toMatchObject({ state: "failed", outcomeCode: "destination_unresolvable", requestCiphertext: null });
    expect(sent.length).toBe(sentBefore);
  });

  describe("retrying an async execution by its Tool's policy (P3)", () => {
    const retryPolicy = { strategy: "fixed", maxRetries: 2, baseDelaySeconds: 1, maxDelaySeconds: 1, nonRetryableStatusCodes: [] };
    let retrying: { id: string; versionId: string };
    let retryCall: { callId: string; assistantVersionId: string };

    beforeAll(async () => {
      // Waits between attempts are the policy's; the test does not spend real seconds on them.
      executions.sleep = async () => undefined;
      retrying = await publishedTool("send_retrying", {
        serverUrl: TOOL_URL, protocol: "tool-call-envelope", timeoutSec: 120, retryPolicy,
      }, { async: true });
      retryCall = await callUsing([retrying.id], "Retrying Async Assistant");
    });

    async function runOnce(toolCallId: string, script: RuntimeHttpToolResult[]) {
      const accepted = await executions.accept(
        context(retryCall.callId, retryCall.assistantVersionId),
        acceptance(retrying, toolCallId, retryCall.assistantVersionId, { toolName: "send_retrying" }),
      );
      const id = (accepted as { executionId: string }).executionId;
      let calls = 0;
      respond = (input) => input.body?.includes(toolCallId) ? script[Math.min(calls++, script.length - 1)]! : { outcome: "error", reason: "unexpected" };
      const before = sent.length;
      for (const claimed of (await executions.claim("it-retry-worker", { limit: 20, leaseMs: 60_000 })).filter((entry) => entry.row.id === id)) {
        await executions.execute(claimed);
      }
      return { row: await readRow(id), sends: sent.slice(before).filter((entry) => entry.body?.includes(toolCallId)) };
    }

    const delivered = (toolCallId: string): RuntimeHttpToolResult =>
      ({ outcome: "ok", statusCode: 200, body: JSON.stringify({ results: [{ toolCallId, result: "sent" }] }), truncated: false });

    it("retries a 5xx within the budget and succeeds, with one idempotency key", async () => {
      const { row, sends } = await runOnce("tc_retry_503", [
        { outcome: "ok", statusCode: 503, body: "unavailable", truncated: false },
        delivered("tc_retry_503"),
      ]);
      expect(row).toMatchObject({ state: "succeeded", outcomeCode: "delivered", attempts: 2, requestCiphertext: null });
      expect(sends).toHaveLength(2);
      expect(sends[1]!.headers["idempotency-key"]).toBe(sends[0]!.headers["idempotency-key"]);
    });

    it("retries requests that provably never reached the server", async () => {
      const { row, sends } = await runOnce("tc_retry_unsent", [
        { outcome: "error", reason: "transport error (Error)", notSent: true },
        { outcome: "error", reason: "transport error (Error)", notSent: true },
        delivered("tc_retry_unsent"),
      ]);
      expect(row).toMatchObject({ state: "succeeded", attempts: 3 });
      expect(sends).toHaveLength(3);
    });

    it("never re-sends an execution whose outcome is unknown", async () => {
      const { row, sends } = await runOnce("tc_retry_unknown", [
        { outcome: "error", reason: "transport error (Error)" },
        delivered("tc_retry_unknown"),
      ]);
      expect(row).toMatchObject({ state: "failed", outcomeCode: "unreachable", attempts: 1 });
      expect(sends).toHaveLength(1);
    });
  });

  it("refuses a finished execution that still holds its request, and a deadline beyond 300 seconds", async () => {
    const accepted = await executions.accept(context(admitted.callId, admitted.assistantVersionId), acceptance(tool, "tc_constraints", admitted.assistantVersionId));
    const id = (accepted as { executionId: string }).executionId;
    await expect(db.db.execute(sql`
      UPDATE tool_executions SET state = 'succeeded', outcome_code = 'delivered', completed_at = clock_timestamp() WHERE id = ${id}
    `)).rejects.toMatchObject({ cause: expect.objectContaining({ code: "23514" }) });
    await expect(db.db.execute(sql`
      UPDATE tool_executions SET deadline_at = accepted_at + interval '301 seconds' WHERE id = ${id}
    `)).rejects.toMatchObject({ cause: expect.objectContaining({ code: "23514" }) });
  });
});
