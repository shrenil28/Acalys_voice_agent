import { describe, expect, it } from "vitest";
import {
  ENVELOPE_LIMITS,
  NO_SHARED_CONTEXT,
  decodeToolCallResponse,
  encodeToolCallEnvelope,
  sharedSections,
  type SharedToolContext,
  type ToolInvocationContext,
} from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * Tool-call envelopes for Function Tools (owner decisions, 15 September 2026): source-neutral codecs
 * over one canonical tool call, and a least-privilege context -- execution identity always, anything
 * conversational only by per-Tool opt-in AND organization policy, always within hard limits.
 */

const ALL: SharedToolContext = { customer: true, phoneNumber: true, conversation: true, variables: true };

function context(overrides: Partial<ToolInvocationContext> = {}): ToolInvocationContext {
  return {
    callId: "call_1",
    callType: "web",
    assistant: { id: null, name: "Support", versionId: "asstv_1" },
    complianceMode: "off",
    privacyMode: false,
    customer: { name: "Ada", number: "+15550100", email: "ada@example.com", ssn: "000-00-0000" },
    phoneNumber: { id: "pn_1", number: "+15550199", name: "Main", twilioAuthToken: "SECRET" },
    conversation: [
      { role: "system", content: "internal prompt" },
      { role: "user", content: "Where is my order?" },
      { role: "assistant", content: "Let me check." },
      { role: "tool", content: "raw tool output" },
    ],
    variables: { tier: "gold", call: { id: "call_1" }, customer: { number: "+15550100" }, now: "2026-09-15T00:00:00.000Z" },
    ...overrides,
  };
}

const tool = { toolId: "tool_1", versionId: "toolv_1", name: "lookup_order", description: "Look up an order.", parameters: { type: "object", properties: { id: { type: "string" } } }, strict: false };

function encode(overrides: Partial<Parameters<typeof encodeToolCallEnvelope>[0]> = {}) {
  const body = encodeToolCallEnvelope({
    protocol: "tool-call-envelope", toolCallId: "tc_1", arguments: { id: "o_1" }, tool, shared: NO_SHARED_CONTEXT,
    context: context(), now: new Date("2026-09-15T10:00:00.000Z"), maxBytes: 256 * 1024, ...overrides,
  });
  return body === null ? null : JSON.parse(body);
}

describe("the native tool-call envelope", () => {
  it("always carries the call's execution identity, and nothing conversational by default", () => {
    expect(encode()).toEqual({
      type: "runtime.tool.calls.requested",
      version: 1,
      sentAt: "2026-09-15T10:00:00.000Z",
      toolCalls: [{ id: "tc_1", name: "lookup_order", arguments: { id: "o_1" } }],
      tool: { id: "tool_1", versionId: "toolv_1", name: "lookup_order", description: "Look up an order.", parameters: tool.parameters, strict: false },
      call: { id: "call_1", type: "web", status: "in-progress" },
      assistant: { id: null, name: "Support", versionId: "asstv_1" },
    });
  });

  it("shares only allowlisted fields of what the Tool opted into", () => {
    const body = encode({ shared: ALL });
    expect(body.customer).toEqual({ name: "Ada", number: "+15550100", email: "ada@example.com" });
    expect(body.phoneNumber).toEqual({ id: "pn_1", number: "+15550199", name: "Main" });
    // Only the words exchanged with the caller: never the system prompt or raw tool output.
    expect(body.conversation).toEqual({
      messages: [{ role: "user", content: "Where is my order?" }, { role: "assistant", content: "Let me check." }],
      truncated: false,
    });
    // Protected signalling roots never travel as variables.
    expect(body.variables).toEqual({ tier: "gold", now: "2026-09-15T00:00:00.000Z" });
    expect(JSON.stringify(body)).not.toContain("000-00-0000");
    expect(JSON.stringify(body)).not.toContain("SECRET");
  });

  it("shares nothing conversational where organization policy does not allow it, whatever the Tool opted into", () => {
    for (const denied of [{ complianceMode: "hipaa" as const }, { privacyMode: true }, { complianceMode: undefined }]) {
      expect(sharedSections(ALL, context(denied)), JSON.stringify(denied)).toEqual({});
    }
  });

  it("keeps every section within its limit", () => {
    const huge = "x".repeat(ENVELOPE_LIMITS.customerBytes);
    expect(sharedSections(ALL, context({ customer: { name: huge } })).customer).toBeUndefined();

    const long = Array.from({ length: 120 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `${index} ${"y".repeat(5_000)}` }));
    const conversation = sharedSections(ALL, context({ conversation: long })).conversation!;
    expect(conversation.truncated).toBe(true);
    expect(conversation.messages.length).toBeLessThanOrEqual(ENVELOPE_LIMITS.conversationMessages);
    expect(conversation.messages.every((message) => message.content.length <= ENVELOPE_LIMITS.conversationMessageChars)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(conversation.messages))).toBeLessThanOrEqual(ENVELOPE_LIMITS.conversationBytes);
    // The newest messages survive.
    expect(conversation.messages.at(-1)?.content.startsWith("119 ")).toBe(true);
  });

  it("sheds conversational sections before failing, and never cuts the tool call itself", () => {
    const full = encodeToolCallEnvelope({
      protocol: "tool-call-envelope", toolCallId: "tc_1", arguments: { id: "o_1" }, tool, shared: ALL,
      context: context(), now: new Date(), maxBytes: 256 * 1024,
    })!;
    const withoutConversation = JSON.parse(encodeToolCallEnvelope({
      protocol: "tool-call-envelope", toolCallId: "tc_1", arguments: { id: "o_1" }, tool, shared: ALL,
      context: context(), now: new Date(), maxBytes: Buffer.byteLength(full) - 1,
    })!);
    expect(withoutConversation.conversation).toBeUndefined();
    expect(withoutConversation.toolCalls).toEqual([{ id: "tc_1", name: "lookup_order", arguments: { id: "o_1" } }]);
    expect(encode({ maxBytes: 50 })).toBeNull();
  });
});

describe("the external-compatible tool-call envelope", () => {
  it("follows the published schema: arguments as a JSON string, the tool with its call, the version label", () => {
    const body = encode({ protocol: "compatible-tool-call-envelope", shared: ALL });
    expect(body.message.type).toBe("tool-calls");
    expect(body.message.timestamp).toBe(Date.parse("2026-09-15T10:00:00.000Z"));
    expect(body.message.toolCallList).toEqual([{ id: "tc_1", type: "function", function: { name: "lookup_order", arguments: "{\"id\":\"o_1\"}" } }]);
    expect(body.message.toolWithToolCallList[0]).toMatchObject({
      type: "function", function: { name: "lookup_order", parameters: tool.parameters }, toolCall: body.message.toolCallList[0],
    });
    expect(body.message.assistantVersion).toBe("asstv_1");
    expect(body.message.artifact.messages).toEqual([{ role: "user", message: "Where is my order?" }, { role: "bot", message: "Let me check." }]);
    // The compatible schema has no field for variables, so nothing is invented for them.
    expect(JSON.stringify(body)).not.toContain("gold");
  });
});

describe("decoding a tool-call response", () => {
  const decode = (body: unknown, overrides: Partial<Parameters<typeof decodeToolCallResponse>[0]> = {}) =>
    decodeToolCallResponse({ protocol: "compatible-tool-call-envelope", toolCallId: "tc_1", statusCode: 200, body: JSON.stringify(body), truncated: false, ...overrides });

  it("returns this call's result, and parses a JSON result for variable extraction", () => {
    expect(decode({ results: [{ toolCallId: "other", result: "no" }, { toolCallId: "tc_1", result: "{\"status\":\"shipped\"}" }] }))
      .toEqual({ kind: "result", output: "{\"status\":\"shipped\"}", payload: { status: "shipped" } });
    expect(decode({ results: [{ toolCallId: "tc_1", result: { status: "shipped" } }] }))
      .toMatchObject({ kind: "result", output: "{\"status\":\"shipped\"}", payload: { status: "shipped" } });
  });

  it("returns this call's error, and a response-level error when there is no entry", () => {
    expect(decode({ results: [{ toolCallId: "tc_1", error: "Order not found" }] })).toEqual({ kind: "error", output: "Order not found" });
    expect(decode({ error: "Service down" })).toEqual({ kind: "error", output: "Service down" });
  });

  it("uses a server line only when it matches the outcome, as a hint when marked system", () => {
    expect(decode({ results: [{ toolCallId: "tc_1", result: "ok", message: { type: "request-complete", content: "All done.", endCallAfterSpokenEnabled: true } }] }))
      .toMatchObject({ kind: "result", spokenLine: { text: "All done.", asSystemHint: false, endCallAfterSpoken: true } });
    expect(decode({ results: [{ toolCallId: "tc_1", result: "ok", message: { type: "request-failed", content: "Wrong type." } }] })).not.toHaveProperty("spokenLine");
    expect(decode({ results: [{ toolCallId: "tc_1", error: "no", message: { type: "request-failed", content: "Sorry.", role: "system", endCallAfterSpokenEnabled: true } }] }))
      .toMatchObject({ kind: "error", spokenLine: { text: "Sorry.", asSystemHint: true, endCallAfterSpoken: false } });
    expect(decodeToolCallResponse({
      protocol: "tool-call-envelope", toolCallId: "tc_1", statusCode: 200, truncated: false,
      body: JSON.stringify({ results: [{ toolCallId: "tc_1", result: "ok", spoken: { kind: "complete", text: "Booked." } }] }),
    })).toMatchObject({ kind: "result", spokenLine: { text: "Booked.", asSystemHint: false, endCallAfterSpoken: false } });
  });

  it("never guesses a result from a response it cannot read", () => {
    expect(decode({ results: [] })).toMatchObject({ kind: "invalid" });
    expect(decode({ results: [{ toolCallId: "tc_1" }] })).toMatchObject({ kind: "invalid" });
    expect(decode({ results: [{ toolCallId: "tc_1", result: "ok" }] }, { statusCode: 500 })).toMatchObject({ kind: "invalid", reason: "the server returned HTTP 500" });
    expect(decodeToolCallResponse({ protocol: "tool-call-envelope", toolCallId: "tc_1", statusCode: 200, body: "not json", truncated: false })).toMatchObject({ kind: "invalid" });
    expect(decode({ results: [{ toolCallId: "tc_1", result: "ok" }] }, { truncated: true })).toMatchObject({ kind: "invalid" });
  });
});
