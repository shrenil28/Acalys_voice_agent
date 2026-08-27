import { describe, expect, it } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";

function snapshot(tools: AssistantVersionSnapshot["tools"]): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [], tools,
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "v", name: "V" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  } as AssistantVersionSnapshot;
}

const invoke = (name: string) => ({ callId: "c1", name, arguments: "{}" });

describe("buildRuntimeToolSet", () => {
  it("advertises an enabled endCall tool under a callable name", () => {
    // "End Call" is a display name; the model emits the name verbatim, so it must be a
    // callable identifier rather than whatever the customer typed for the UI.
    const set = buildRuntimeToolSet(snapshot([{ type: "endCall", name: "End Call", description: "Hang up.", enabled: true }]));
    expect(set.definitions).toEqual([
      { name: "endCall", description: "Hang up.", parameters: { type: "object", properties: {}, additionalProperties: false } },
    ]);
  });

  it("prefers a valid customer function name over the type", () => {
    const set = buildRuntimeToolSet(snapshot([
      { type: "endCall", name: "End Call", description: "", enabled: true, functionName: "hang_up" },
    ]));
    expect(set.definitions[0]!.name).toBe("hang_up");
    // Falls back rather than advertising something the model cannot emit.
    const invalid = buildRuntimeToolSet(snapshot([
      { type: "endCall", name: "End Call", description: "", enabled: true, functionName: "hang up!" },
    ]));
    expect(invalid.definitions[0]!.name).toBe("endCall");
  });

  it("gives an undescribed tool a usable description", () => {
    // An empty description tells the model nothing about when to reach for the tool.
    const set = buildRuntimeToolSet(snapshot([{ type: "endCall", name: "End Call", description: "  ", enabled: true }]));
    expect(set.definitions[0]!.description).toContain("End the call");
  });

  it("omits disabled and unexecutable tools", () => {
    const set = buildRuntimeToolSet(snapshot([
      { type: "endCall", name: "Off", description: "", enabled: false },
      { type: "transferCall", name: "Transfer", description: "", enabled: true, destNumber: "+15550100" },
      { type: "function", name: "Lookup", description: "", enabled: true, functionName: "lookup" },
    ]));
    expect(set.definitions).toEqual([]);
  });

  it("keeps the first of two tools sharing a model-visible name", () => {
    // Two tools with one name are ambiguous to the model that has to pick one; resolving it
    // deterministically beats letting the last silently replace the first.
    const set = buildRuntimeToolSet(snapshot([
      { type: "endCall", name: "First", description: "first", enabled: true, functionName: "finish" },
      { type: "endCall", name: "Second", description: "second", enabled: true, functionName: "finish" },
    ]));
    expect(set.definitions).toHaveLength(1);
    expect(set.definitions[0]!.description).toBe("first");
  });

  it("reports an end-of-call outcome for endCall", async () => {
    const set = buildRuntimeToolSet(snapshot([{ type: "endCall", name: "End", description: "", enabled: true }]));
    await expect(set.execute(invoke("endCall"))).resolves.toMatchObject({ endsCall: true });
  });

  it("reports an unadvertised name as a recoverable tool error, not a failure", async () => {
    // A model can emit a name that was never advertised. Throwing here would end a live call
    // over a model mistake the model could have corrected out loud.
    const set = buildRuntimeToolSet(snapshot([{ type: "endCall", name: "End", description: "", enabled: true }]));
    const outcome = await set.execute(invoke("charge_card"));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.endsCall).toBeUndefined();
    expect(outcome.output).toContain("charge_card");
  });

  it("does not execute a tool it refused to advertise", async () => {
    const set = buildRuntimeToolSet(snapshot([{ type: "endCall", name: "Off", description: "", enabled: false }]));
    await expect(set.execute(invoke("endCall"))).resolves.toMatchObject({ isError: true });
  });
});
