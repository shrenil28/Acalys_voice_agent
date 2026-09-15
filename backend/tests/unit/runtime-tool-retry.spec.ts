import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";
import type { ToolRetryPolicy } from "../../src/modules/runtime/tool-retry.js";

/*
 * Retries on a synchronous Function Tool (owner decisions, 15 September 2026): only a request that
 * never reached the server, or a 429/5xx not listed as non-retryable, is retried; every attempt and
 * delay fit inside the Tool's own timeout, because the caller waits in silence; and every attempt
 * carries the same idempotency key.
 */

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Retry", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

const policy: ToolRetryPolicy = { strategy: "fixed", maxRetries: 2, baseDelaySeconds: 1, maxDelaySeconds: 1, nonRetryableStatusCodes: [] };

function resolved(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_r", versionId: "toolv_r", name: "check_stock", description: "Check stock.",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    url: "https://tools.example.com/stock", method: "POST", timeoutMs: 20_000, headers: {},
    staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: false, messages: [], protocol: "direct", sharedContext: NO_SHARED_CONTEXT, destination: null, signingSecret: null,
    retryPolicy: policy,
    ...overrides,
  };
}

const ok = (statusCode: number, body = "{}"): RuntimeHttpToolResult => ({ outcome: "ok", statusCode, body, truncated: false });

function harness(tool: ResolvedRuntimeTool, responses: RuntimeHttpToolResult[]) {
  const sent: RuntimeHttpToolRequest[] = [];
  const delays: number[] = [];
  const client = {
    send: vi.fn(async (input: RuntimeHttpToolRequest) => {
      sent.push(input);
      return responses[Math.min(sent.length - 1, responses.length - 1)]!;
    }),
  };
  const set = buildRuntimeToolSet(snapshot(), {
    tools: [tool], client, context: { callId: "call_r", sessionId: "s_r" },
    sleep: async (ms) => { delays.push(ms); },
  });
  return { set, sent, delays };
}

const call = { callId: "tc_r", name: "check_stock", arguments: "{}" };

describe("retrying a synchronous Function Tool", () => {
  it("retries a 5xx and succeeds, with the same idempotency key on every attempt", async () => {
    const h = harness(resolved(), [ok(503), ok(200, "{\"inStock\":true}")]);
    const outcome = await h.set.execute(call);
    expect(outcome).toEqual({ output: "HTTP 200\n{\"inStock\":true}" });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.headers["idempotency-key"]).toBe(h.sent[0]!.headers["idempotency-key"]);
    expect(h.delays).toEqual([1_000]);
  });

  it("retries a request that provably never reached the server", async () => {
    const h = harness(resolved(), [{ outcome: "error", reason: "transport error (Error)", notSent: true }, ok(200)]);
    expect((await h.set.execute(call)).isError).toBeUndefined();
    expect(h.sent).toHaveLength(2);
  });

  it("never retries a request that may already have acted", async () => {
    const h = harness(resolved(), [{ outcome: "error", reason: "transport error (Error)", timedOut: true }, ok(200)]);
    const outcome = await h.set.execute(call);
    expect(outcome.isError).toBe(true);
    expect(h.sent).toHaveLength(1);
  });

  it("never retries a client error, or a status the policy lists as non-retryable", async () => {
    expect(harness(resolved(), [ok(404), ok(200)]).set.execute(call)).resolves.toMatchObject({ isError: true });
    const notFound = harness(resolved(), [ok(404), ok(200)]);
    await notFound.set.execute(call);
    expect(notFound.sent).toHaveLength(1);

    const listed = harness(resolved({ retryPolicy: { ...policy, nonRetryableStatusCodes: [503] } }), [ok(503), ok(200)]);
    await listed.set.execute(call);
    expect(listed.sent).toHaveLength(1);
  });

  it("stops at the policy's retry count", async () => {
    const h = harness(resolved(), [ok(500), ok(500), ok(500), ok(200)]);
    const outcome = await h.set.execute(call);
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.output.startsWith("HTTP 500")).toBe(true);
    expect(h.sent).toHaveLength(3);
  });

  it("does not start a retry that could not finish inside the Tool's timeout", async () => {
    // A one second delay plus the minimum attempt does not fit in 1.5 seconds.
    const h = harness(resolved({ timeoutMs: 1_500 }), [ok(503), ok(200)]);
    await h.set.execute(call);
    expect(h.sent).toHaveLength(1);
    expect(h.delays).toEqual([]);
  });

  it("gives every attempt only what is left of the Tool's timeout", async () => {
    const h = harness(resolved(), [ok(502), ok(200)]);
    await h.set.execute(call);
    expect(h.sent[0]!.timeoutMs).toBeLessThanOrEqual(20_000);
    expect(h.sent[1]!.timeoutMs).toBeLessThanOrEqual(h.sent[0]!.timeoutMs);
  });

  it("never retries without a policy", async () => {
    const h = harness(resolved({ retryPolicy: null }), [ok(503), ok(200)]);
    await h.set.execute(call);
    expect(h.sent).toHaveLength(1);
  });

  it("retries an envelope Tool's 5xx before reading any result", async () => {
    const h = harness(
      resolved({ protocol: "tool-call-envelope", destination: "tool" }),
      [ok(502, "bad gateway"), ok(200, JSON.stringify({ results: [{ toolCallId: "tc_r", result: "12 in stock" }] }))],
    );
    expect(await h.set.execute(call)).toEqual({ output: "12 in stock" });
    expect(h.sent).toHaveLength(2);
  });
});
