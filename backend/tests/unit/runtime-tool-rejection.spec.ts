import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RejectionPlan } from "../../src/modules/conditions/condition.schemas.js";
import type { ConditionContext } from "../../src/modules/runtime/runtime-conditions.js";
import type { RuntimeHttpToolRequest } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool, ResolvedVoicemailTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { frozenRejectionPlan } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { TOOL_CALL_REJECTED_OUTPUT, buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { RuntimeVariableBag } from "../../src/modules/runtime/runtime-variable-bag.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * Rejection plans on reusable Tools (owner decisions, 15 September 2026): a refused call is a decision,
 * not a failure. It is decided before anything the call would do, the model is told in a stable way that
 * never names the matched condition, and an authored line plays only when one is set.
 */

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Rejections", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false, voicemailMessage: "Hi" },
  } as AssistantVersionSnapshot;
}

const plan = (overrides: Partial<RejectionPlan> = {}): RejectionPlan => ({
  mode: "on-condition",
  operator: "and",
  message: "",
  conditions: [{ kind: "regex", pattern: "cancel", role: "user", position: -1, negate: false }],
  ...overrides,
});

function http(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_r", versionId: "toolv_r", name: "cancel_order", description: "Cancel an order.",
    parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false },
    url: "https://tools.example.com/cancel", method: "POST", timeoutMs: 20_000, headers: {},
    staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: false, messages: [], protocol: "direct", sharedContext: NO_SHARED_CONTEXT, destination: null, signingSecret: null,
    rejectionPlan: plan(),
    ...overrides,
  };
}

const mailbox = (overrides: Partial<ResolvedVoicemailTool> = {}): ResolvedVoicemailTool => ({
  toolId: "tool_v", versionId: "toolv_v", name: "leave_voicemail", description: "Leave a voicemail.",
  mode: "custom", script: "Hi from {{company}}", rejectionPlan: plan({ conditions: [{ kind: "template", expression: "{% if company == 'Acme' %}true{% endif %}", negate: false }] }),
  ...overrides,
});

function harness(tools: { http?: ResolvedRuntimeTool[]; voicemail?: ResolvedVoicemailTool[] }) {
  const sent: RuntimeHttpToolRequest[] = [];
  const client = { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return { outcome: "ok" as const, statusCode: 200, body: "{}", truncated: false }; }) };
  const accept = vi.fn();
  const variableBag = new RuntimeVariableBag();
  variableBag.merge({ company: "Acme", first_name: "Ada" }, { source: "SYSTEM", trust: "server", allowProtected: false, operationId: "test" });
  const set = buildRuntimeToolSet(snapshot(), {
    tools: tools.http ?? [], voicemail: tools.voicemail ?? [], client, variableBag,
    asyncExecutions: { accept } as never,
  });
  return { set, sent, accept, client };
}

const saidCancel: ConditionContext = { messages: [{ role: "user", content: "please cancel it" }], variables: {} };
const saidNothing: ConditionContext = { messages: [{ role: "user", content: "what is my balance" }], variables: {} };
const call = (name: string, args: unknown = { id: 7 }) => ({ callId: "tc_r", name, arguments: JSON.stringify(args) });

describe("rejecting a reusable HTTP Tool call", () => {
  it("refuses with the stable result, and never names what matched", () => {
    const h = harness({ http: [http()] });
    const outcome = h.set.rejection!(call("cancel_order"), saidCancel);
    expect(outcome).toEqual({ output: TOOL_CALL_REJECTED_OUTPUT, isError: true, rejected: true });
    expect(JSON.parse(outcome!.output)).toEqual({ code: "tool_call_rejected", message: "The tool call was rejected by its configured rejection policy." });
    expect(outcome!.output).not.toContain("cancel");
    expect(h.sent).toHaveLength(0);
  });

  it("lets the call run when the plan does not match", async () => {
    const h = harness({ http: [http()] });
    expect(h.set.rejection!(call("cancel_order"), saidNothing)).toBeNull();
    expect((await h.set.execute(call("cancel_order"))).isError).toBeUndefined();
    expect(h.sent).toHaveLength(1);
  });

  it("speaks the authored line through the trusted lane, rendered over the call's variables", () => {
    const h = harness({ http: [http({ rejectionPlan: plan({ message: "Sorry {{first_name}}, I can't cancel that yet." }) })] });
    expect(h.set.rejection!(call("cancel_order"), saidCancel)?.spokenLine).toEqual({
      text: "Sorry Ada, I can't cancel that yet.", asSystemHint: false, endCallAfterSpoken: false,
    });
  });

  it("decides only calls that could otherwise run: invalid arguments stay the model's error", async () => {
    const h = harness({ http: [http()] });
    expect(h.set.rejection!(call("cancel_order", { id: "seven" }), saidCancel)).toBeNull();
    expect((await h.set.execute(call("cancel_order", { id: "seven" }))).output).toContain("did not satisfy its published schema");
  });

  it("refuses an async Tool before anything is accepted", () => {
    const h = harness({ http: [http({ async: true })] });
    expect(h.set.rejection!(call("cancel_order"), saidCancel)?.rejected).toBe(true);
    expect(h.accept).not.toHaveBeenCalled();
  });

  it("never refuses without a plan, with a never plan, or for a name it does not know", () => {
    const h = harness({ http: [http({ rejectionPlan: null }), http({ name: "other_tool", rejectionPlan: undefined })] });
    expect(h.set.rejection!(call("cancel_order"), saidCancel)).toBeNull();
    expect(h.set.rejection!(call("other_tool"), saidCancel)).toBeNull();
    expect(h.set.rejection!(call("unknown_tool"), saidCancel)).toBeNull();
    expect(harness({ http: [http({ rejectionPlan: plan({ mode: "never", conditions: [] }) })] }).set.rejection!(call("cancel_order"), saidCancel)).toBeNull();
  });
});

describe("rejecting a voicemail Tool call", () => {
  it("refuses before anything is left, so the call is not ended", () => {
    const h = harness({ voicemail: [mailbox()] });
    // Conditions decide from the context the session passes: its transcript and the call's variables.
    const outcome = h.set.rejection!(call("leave_voicemail", {}), { messages: [], variables: { company: "Acme" } });
    expect(outcome).toMatchObject({ rejected: true, isError: true });
    expect(outcome).not.toHaveProperty("voicemail");
    expect(outcome).not.toHaveProperty("endsCall");
  });

  it("leaves the voicemail when the plan does not match", async () => {
    const h = harness({ voicemail: [mailbox({ rejectionPlan: plan({ conditions: [{ kind: "template", expression: "{% if company == 'Other' %}true{% endif %}", negate: false }] }) })] });
    expect(h.set.rejection!(call("leave_voicemail", {}), { messages: [], variables: { company: "Acme" } })).toBeNull();
    expect(await h.set.execute(call("leave_voicemail", {}))).toMatchObject({ endsCall: true, voicemail: { message: "Hi from Acme" } });
  });
});

describe("freezing a version's rejection plan", () => {
  it("keeps only plans that can refuse, and refuses a stored plan that no longer parses", () => {
    expect(frozenRejectionPlan(undefined)).toBeNull();
    expect(frozenRejectionPlan({ mode: "never" })).toBeNull();
    expect(frozenRejectionPlan(plan())).toMatchObject({ mode: "on-condition" });
    expect(frozenRejectionPlan({ mode: "on-condition", conditions: [] })).toBe("invalid");
    expect(frozenRejectionPlan({ mode: "sometimes" })).toBe("invalid");
  });
});
