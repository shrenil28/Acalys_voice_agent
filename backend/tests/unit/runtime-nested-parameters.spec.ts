import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RuntimeHttpToolRequest } from "../../src/modules/runtime/runtime-http-tool-client.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { RuntimeVariableBag } from "../../src/modules/runtime/runtime-variable-bag.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";
import { toParameterJsonSchema, type ParameterProperty } from "../../src/modules/tools/parameter-schema.js";

/*
 * Nested parameters and alias expressions at the runtime boundary (owner decisions, 15 September
 * 2026): the model's arguments are checked at every level before anything is sent, and an alias
 * expression renders strictly over this response's extracted variables.
 */

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Nested", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

const prop = (overrides: Partial<ParameterProperty> & { name: string }): ParameterProperty => ({
  type: "string", description: "", enumValues: [], required: false, ...overrides,
});

const parameters = toParameterJsonSchema({
  properties: [
    prop({
      name: "order", type: "object", required: true,
      properties: [
        prop({ name: "id", type: "integer", required: true }),
        prop({ name: "lines", type: "array", items: prop({ name: "line", type: "object", properties: [prop({ name: "sku", required: true, pattern: "^[A-Z]{3}$" })] }) }),
      ],
    }),
  ],
}, true)!;

function resolved(overrides: Partial<ResolvedRuntimeTool> = {}): ResolvedRuntimeTool {
  return {
    toolId: "tool_n", versionId: "toolv_n", name: "place_order", description: "Place an order.",
    parameters, url: "https://tools.example.com/orders", method: "POST", timeoutMs: 20_000, headers: {},
    staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: false, messages: [], protocol: "direct", sharedContext: NO_SHARED_CONTEXT, destination: null, signingSecret: null,
    ...overrides,
  };
}

function harness(tool: ResolvedRuntimeTool, body = "{}", variableBag = new RuntimeVariableBag()) {
  const sent: RuntimeHttpToolRequest[] = [];
  const client = { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return { outcome: "ok" as const, statusCode: 200, body, truncated: false }; }) };
  return { set: buildRuntimeToolSet(snapshot(), { tools: [tool], client, variableBag }), sent, variableBag };
}

const call = (args: unknown) => ({ callId: "tc_n", name: "place_order", arguments: JSON.stringify(args) });

describe("nested parameters at the runtime boundary", () => {
  it("sends arguments that satisfy every level", async () => {
    const h = harness(resolved());
    const outcome = await h.set.execute(call({ order: { id: 7, lines: [{ sku: "ABC" }] } }));
    expect(outcome.isError).toBeUndefined();
    expect(JSON.parse(h.sent[0]!.body!)).toEqual({ order: { id: 7, lines: [{ sku: "ABC" }] } });
  });

  it("refuses a nested violation before anything is sent", async () => {
    for (const args of [
      { order: { id: 7.5 } },
      { order: { id: 7, lines: [{ sku: "abc" }] } },
      { order: { id: 7, lines: [{}] } },
      { order: { id: 7, surprise: true } },
    ]) {
      const h = harness(resolved());
      const outcome = await h.set.execute(call(args));
      expect(outcome, JSON.stringify(args)).toMatchObject({ isError: true });
      expect(outcome.output).toContain("did not satisfy its published schema");
      expect(h.sent).toHaveLength(0);
    }
  });
});

describe("alias expressions over a Tool response", () => {
  const withAlias = (expression: string) => resolved({
    parameters: { type: "object", properties: {}, additionalProperties: true },
    responseVariables: [
      { name: "first", type: "String", required: true },
      { name: "middle", type: "String", required: false },
      { name: "last", type: "String", required: true },
    ],
    aliases: [{ from: "", to: "fullName", expression }],
  });

  it("composes this response's extracted values into a string variable", async () => {
    const h = harness(withAlias("{{ first }} {{ last }}"), JSON.stringify({ first: "Ada", last: "Lovelace" }));
    expect((await h.set.execute(call({}))).isError).toBeUndefined();
    expect(h.variableBag.snapshot()).toMatchObject({ first: "Ada", last: "Lovelace", fullName: "Ada Lovelace" });
  });

  it("fails the extraction when the expression needs a value the response did not provide", async () => {
    const h = harness(withAlias("{{ first }} {{ middle }} {{ last }}"), JSON.stringify({ first: "Ada", last: "Lovelace" }));
    const outcome = await h.set.execute(call({}));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.output).toContain("references a value this response did not provide");
    expect(h.variableBag.snapshot()).not.toHaveProperty("fullName");
  });
});
