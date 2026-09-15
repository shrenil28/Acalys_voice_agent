import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { AsyncToolAcceptance, AsyncToolAcceptor } from "../../src/modules/runtime/async-tool-execution.js";
import type { RuntimeHttpToolRequest } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT, type ToolInvocationContext } from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * An async Function Tool in the live session (owner decisions, 15 September 2026): the call is
 * persisted durably and the model is acknowledged at once. Nothing is sent from the session, the
 * stored request is configuration-free, and without a durable acceptor the Tool refuses rather
 * than making a caller wait on a Tool configured not to be waited on.
 */

const SECRET = "Bearer SYNTHETIC-ASYNC-HEADER-71";

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Support", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

function resolved(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_q", versionId: "toolv_q", name: "send_quotation", description: "Send a quotation.",
    parameters: { type: "object", properties: { email: { type: "string" } }, additionalProperties: false },
    url: "https://tools.example.com/quotations", method: "POST", timeoutMs: 120_000,
    headers: { authorization: SECRET }, staticFields: [{ key: "channel", type: "String", value: "voice" }],
    responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: true, messages: [], protocol: "compatible-tool-call-envelope",
    sharedContext: { ...NO_SHARED_CONTEXT, customer: true, conversation: true },
    destination: "tool", signingSecret: null,
    ...overrides,
  };
}

const invocation: ToolInvocationContext = {
  callId: "call_q", callType: "web", assistant: { id: null, name: "Support", versionId: "asstv_q" },
  complianceMode: "off", privacyMode: false,
  customer: { name: "Ada", number: "+15550100", ssn: "000-00-0000" }, phoneNumber: null,
  conversation: [{ role: "user", content: "Please send the quotation to me." }], variables: {},
};

function harness(tool: ResolvedRuntimeTool, acceptor?: AsyncToolAcceptor) {
  const sent: RuntimeHttpToolRequest[] = [];
  const client = { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return { outcome: "ok" as const, statusCode: 200, body: "{}", truncated: false }; }) };
  const set = buildRuntimeToolSet(snapshot(), {
    tools: [tool], client, context: { callId: "call_q", sessionId: "s_q" },
    ...(acceptor ? { asyncExecutions: acceptor } : {}),
  });
  return { set, sent, client };
}

const call = { callId: "tc_q", name: "send_quotation", arguments: "{\"email\":\"ada@example.com\"}" };

describe("an async Function Tool in the live session", () => {
  it("persists the execution, acknowledges the model, and sends nothing from the session", async () => {
    const accepted: AsyncToolAcceptance[] = [];
    const acceptor: AsyncToolAcceptor = { accept: vi.fn(async (input) => { accepted.push(input); return { ok: true as const, executionId: "texec_1" }; }) };
    const h = harness(resolved(), acceptor);

    const outcome = await h.set.execute(call, invocation);
    expect(outcome).toMatchObject({ accepted: true });
    expect(outcome.isError).toBeUndefined();
    expect(outcome.output).toContain("started");
    expect(outcome.output).toContain("will not be reported");
    expect(h.client.send).not.toHaveBeenCalled();

    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({
      toolId: "tool_q", toolVersionId: "toolv_q", toolName: "send_quotation", toolCallId: "tc_q", timeoutSeconds: 120,
    });
    expect(accepted[0]!.request.arguments).toEqual({ email: "ada@example.com", channel: "voice" });
  });

  it("stores only the context sections policy allowed at acceptance, and no configuration or secret", async () => {
    let stored: AsyncToolAcceptance | undefined;
    const acceptor: AsyncToolAcceptor = { accept: async (input) => { stored = input; return { ok: true, executionId: "texec_2" }; } };
    await harness(resolved(), acceptor).set.execute(call, invocation);

    expect(stored!.request.sections).toEqual({
      customer: { name: "Ada", number: "+15550100" },
      conversation: { messages: [{ role: "user", content: "Please send the quotation to me." }], truncated: false },
    });
    expect(stored!.request.identity).toEqual({ callType: "web", assistant: { id: null, name: "Support", versionId: "asstv_q" } });
    const serialized = JSON.stringify(stored);
    for (const forbidden of ["tools.example.com", "SYNTHETIC-ASYNC-HEADER-71", "000-00-0000"]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }

    // Under HIPAA nothing conversational is stored, whatever the Tool opted into.
    let hipaa: AsyncToolAcceptance | undefined;
    await harness(resolved(), { accept: async (input) => { hipaa = input; return { ok: true, executionId: "texec_3" }; } })
      .set.execute(call, { ...invocation, complianceMode: "hipaa" });
    expect(hipaa!.request.sections).toEqual({});
  });

  it("stores no context at all for a direct Tool", async () => {
    let stored: AsyncToolAcceptance | undefined;
    await harness(resolved({ protocol: "direct", destination: null }), { accept: async (input) => { stored = input; return { ok: true, executionId: "texec_4" }; } })
      .set.execute(call, invocation);
    expect(stored!.request.sections).toEqual({});
  });

  it("refuses rather than running synchronously when no durable acceptor is wired in", async () => {
    const h = harness(resolved());
    const outcome = await h.set.execute(call, invocation);
    expect(outcome.isError).toBe(true);
    expect(outcome.output).toContain("was not started");
    expect(outcome.accepted).toBeUndefined();
    expect(h.client.send).not.toHaveBeenCalled();
  });

  it("tells the model when the execution could not be persisted, and acknowledges nothing", async () => {
    const h = harness(resolved(), { accept: async () => ({ ok: false, reason: "background execution is unavailable" }) });
    const outcome = await h.set.execute(call, invocation);
    expect(outcome).toEqual({ output: "The send_quotation tool could not be started: background execution is unavailable", isError: true });
  });

  it("validates arguments before anything is persisted", async () => {
    const acceptor: AsyncToolAcceptor = { accept: vi.fn(async () => ({ ok: true as const, executionId: "texec_5" })) };
    const outcome = await harness(resolved(), acceptor).set.execute({ ...call, arguments: "{\"email\":42}" }, invocation);
    expect(outcome.isError).toBe(true);
    expect(acceptor.accept).not.toHaveBeenCalled();
  });

  it("leaves a synchronous Tool sending from the session as before", async () => {
    const acceptor: AsyncToolAcceptor = { accept: vi.fn(async () => ({ ok: true as const, executionId: "texec_6" })) };
    const h = harness(resolved({ async: false, protocol: "direct", destination: null, timeoutMs: 20_000 }), acceptor);
    const outcome = await h.set.execute(call, invocation);
    expect(outcome).toEqual({ output: "HTTP 200\n{}" });
    expect(h.client.send).toHaveBeenCalledOnce();
    expect(acceptor.accept).not.toHaveBeenCalled();
  });
});
