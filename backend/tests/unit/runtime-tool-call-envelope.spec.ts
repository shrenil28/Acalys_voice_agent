import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT, type ToolInvocationContext } from "../../src/modules/runtime/tool-call-codecs.js";
import { RuntimeVariableBag } from "../../src/modules/runtime/runtime-variable-bag.js";

/*
 * A Function Tool that sends a tool-call envelope runs through the same runtime path as a direct one:
 * schema validation, static fields, pinned transport, credentials and idempotency. Only the framing of
 * the request and the reading of the answer differ.
 */

const SECRET = "Bearer SYNTHETIC-ENVELOPE-TOKEN-1a2b";

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

function resolved(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_1", versionId: "toolv_1", name: "lookup_order", description: "Look up an order.",
    parameters: { type: "object", properties: { id: { type: "string" } }, additionalProperties: false },
    url: "https://tools.example.com/webhook", method: "GET", timeoutMs: 5_000,
    headers: { authorization: SECRET }, staticFields: [{ key: "source", type: "String", value: "voice" }],
    responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: false, messages: [], protocol: "compatible-tool-call-envelope", sharedContext: NO_SHARED_CONTEXT,
    destination: "tool", signingSecret: null,
    ...overrides,
  };
}

function client(body: unknown, statusCode = 200) {
  const sent: RuntimeHttpToolRequest[] = [];
  const result: RuntimeHttpToolResult = { outcome: "ok", statusCode, body: typeof body === "string" ? body : JSON.stringify(body), truncated: false };
  return { sent, client: { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return result; }) } };
}

const invocation: ToolInvocationContext = {
  callId: "call_1", callType: "web", assistant: { id: null, name: "Support", versionId: "asstv_1" },
  complianceMode: "off", privacyMode: false, customer: { number: "+15550100" }, phoneNumber: null,
  conversation: [{ role: "user", content: "Where is my order?" }], variables: {},
};

const call = (args = "{\"id\":\"o_1\"}") => ({ callId: "tc_1", name: "lookup_order", arguments: args });

describe("a Function Tool sending a tool-call envelope", () => {
  it("POSTs the envelope with the model's arguments and static fields, over the same credentials and idempotency", async () => {
    const { client: transport, sent } = client({ results: [{ toolCallId: "tc_1", result: "Shipped Monday." }] });
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client: transport, context: { callId: "call_1", sessionId: "s_1" } });

    const outcome = await set.execute(call(), invocation);
    expect(outcome).toEqual({ output: "Shipped Monday." });
    expect(sent).toHaveLength(1);
    // Always POST, whatever method the Tool configured for direct calls.
    expect(sent[0]).toMatchObject({ url: "https://tools.example.com/webhook", method: "POST" });
    expect(sent[0]!.headers).toMatchObject({ authorization: SECRET, "content-type": "application/json" });
    expect(sent[0]!.headers["idempotency-key"]).toMatch(/^acalys_tool_[0-9a-f]{64}$/);
    const envelope = JSON.parse(sent[0]!.body!);
    expect(JSON.parse(envelope.message.toolCallList[0].function.arguments)).toEqual({ id: "o_1", source: "voice" });
    // Nothing conversational was opted into, so the caller's number did not leave.
    expect(sent[0]!.body).not.toContain("+15550100");
    // The request headers never reach the model.
    expect(outcome.output).not.toContain("SYNTHETIC");
    // The Tool's own server has no Runtime Server signing secret, so nothing claims one.
    expect(sent[0]!.headers).not.toHaveProperty("x-acalys-runtime-signature");
  });

  it("signs a call to an inherited Runtime Server with that server's secret, over the exact bytes sent", async () => {
    const { client: transport, sent } = client({ results: [{ toolCallId: "tc_1", result: "ok" }] });
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({
        protocol: "tool-call-envelope", destination: "assistant_runtime_server",
        signingSecret: "SYNTHETIC-RUNTIME-SIGNING-61", headers: { "X-Runtime-Key": "runtime-header" }, credential: null,
      })],
      client: transport,
    });
    await set.execute(call(), invocation);

    const signature = sent[0]!.headers["x-acalys-runtime-signature"];
    const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature ?? "");
    expect(match).not.toBeNull();
    const expected = createHmac("sha256", "SYNTHETIC-RUNTIME-SIGNING-61").update(`${match![1]}.${sent[0]!.body}`).digest("hex");
    expect(match![2]).toBe(expected);
    expect(sent[0]!.headers).toMatchObject({ "X-Runtime-Key": "runtime-header" });
    // The secret signs; it is never sent.
    expect(JSON.stringify(sent[0])).not.toContain("SYNTHETIC-RUNTIME-SIGNING-61");
  });

  it("returns a server error as a failed Tool, with the server's spoken line", async () => {
    const { client: transport } = client({ results: [{ toolCallId: "tc_1", error: "Order not found", message: { type: "request-failed", content: "I couldn't find that order." } }] });
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client: transport });
    await expect(set.execute(call(), invocation)).resolves.toEqual({
      output: "Order not found", isError: true, spokenLine: { text: "I couldn't find that order.", asSystemHint: false, endCallAfterSpoken: false },
    });
  });

  it("reads response variables from the returned result, not from the envelope around it", async () => {
    const bag = new RuntimeVariableBag();
    const { client: transport } = client({ results: [{ toolCallId: "tc_1", result: "{\"status\":\"shipped\"}" }] });
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ responseVariables: [{ name: "status", type: "String", required: true }] })],
      client: transport, variableBag: bag,
    });
    await expect(set.execute(call(), invocation)).resolves.toEqual({ output: "{\"status\":\"shipped\"}" });
    expect(bag.snapshot()).toMatchObject({ status: "shipped" });
  });

  it("tells the model the server gave no usable result instead of guessing one", async () => {
    const { client: transport } = client({ results: [{ toolCallId: "tc_1", result: "ok" }] }, 502);
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved()], client: transport });
    const outcome = await set.execute(call(), invocation);
    expect(outcome.isError).toBe(true);
    expect(outcome.output).toContain("HTTP 502");
  });

  it("shares nothing conversational when the session gives no context, even if the Tool opted in", async () => {
    const { client: transport, sent } = client({ results: [{ toolCallId: "tc_1", result: "ok" }] });
    const set = buildRuntimeToolSet(snapshot(), {
      tools: [resolved({ protocol: "tool-call-envelope", sharedContext: { customer: true, phoneNumber: true, conversation: true, variables: true } })],
      client: transport,
    });
    await set.execute(call());
    const envelope = JSON.parse(sent[0]!.body!);
    expect(envelope.customer).toBeUndefined();
    expect(envelope.conversation).toBeUndefined();
    expect(envelope.variables).toBeUndefined();
  });

  it("leaves a direct Tool exactly as it was: its method, its raw body and its status output", async () => {
    const { client: transport, sent } = client({ status: "shipped" });
    const set = buildRuntimeToolSet(snapshot(), { tools: [resolved({ protocol: "direct", method: "POST" })], client: transport });
    const outcome = await set.execute(call(), invocation);
    expect(sent[0]).toMatchObject({ method: "POST", body: "{\"id\":\"o_1\",\"source\":\"voice\"}" });
    expect(outcome.output).toBe("HTTP 200\n{\"status\":\"shipped\"}");
  });
});
