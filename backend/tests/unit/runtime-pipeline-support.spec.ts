import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { assertExecutablePipeline } from "../../src/modules/runtime/runtime-pipeline-support.js";

/**
 * Admission is the only honest place to refuse a version this deployment cannot run. Every
 * rejection here is a Call that never starts; the same rejection discovered later is a Call
 * that already has a person on it, failing part-way through a sentence.
 */

function snapshot(overrides: Partial<AssistantVersionSnapshot> = {}): AssistantVersionSnapshot {
  return {
    schemaVersion: 2,
    name: "Published",
    reusableTools: [],
    tools: [],
    files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0, systemPrompt: "p", firstMessage: "hi", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
    ...overrides,
  } as AssistantVersionSnapshot;
}

function rejection(input: AssistantVersionSnapshot): ApiError {
  try {
    assertExecutablePipeline(input);
  } catch (error) {
    return error as ApiError;
  }
  throw new Error("Expected the pipeline to be refused, but it was accepted.");
}

describe("assertExecutablePipeline", () => {
  it("accepts a version whose providers this deployment drives", () => {
    expect(() => assertExecutablePipeline(snapshot())).not.toThrow();
    expect(() => assertExecutablePipeline(snapshot({ voice: { provider: "acalys", voiceId: "v", name: "V" } }))).not.toThrow();
    expect(() => assertExecutablePipeline(snapshot({ voice: { provider: "deepgram", voiceId: "v", name: "V" } }))).not.toThrow();
  });

  it("refuses a transcriber, model or voice provider it has no adapter for", () => {
    const transcriber = rejection(snapshot({ transcriber: { provider: "gladia", model: "m", language: "en-US" } }));
    expect(transcriber.statusCode).toBe(409);
    expect(transcriber.code).toBe("RUNTIME_PIPELINE_UNSUPPORTED");
    expect(transcriber.details).toMatchObject({ unsupported: { transcriber: "gladia" } });

    expect(rejection(snapshot({
      model: { provider: "anthropic", model: "m", temperature: 0, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    })).details).toMatchObject({ unsupported: { model: "anthropic" } });

    // Cartesia is catalogued and selectable but has no adapter, which is where ElevenLabs
    // stood before Round 5 gave it one.
    expect(rejection(snapshot({ voice: { provider: "cartesia", voiceId: "v", name: "V" } })).details)
      .toMatchObject({ unsupported: { voice: "cartesia" } });
  });

  it("accepts a version whose tools this runtime can execute", () => {
    expect(() => assertExecutablePipeline(snapshot({
      tools: [{ type: "endCall", name: "End Call", description: "", enabled: true }],
    } as Partial<AssistantVersionSnapshot>))).not.toThrow();
  });

  /**
   * Advertising a tool the runtime cannot perform would let the model promise the caller
   * something that silently never happens, so an unsupported tool is refused before the Call
   * starts rather than discovered mid-conversation.
   */
  it("refuses a version carrying tools it cannot execute", () => {
    const telephony = rejection(snapshot({
      tools: [{ type: "transferCall", name: "Transfer", description: "", enabled: true, destNumber: "+15550100" }],
    } as Partial<AssistantVersionSnapshot>));
    expect(telephony.code).toBe("RUNTIME_PIPELINE_UNSUPPORTED");
    expect(telephony.details).toMatchObject({ unsupported: { tools: "1" } });

  });

  /**
   * Reusable Tool bindings are judged where the api type is actually known.
   *
   * This function only sees ids and version modes -- whether a binding is an executable HTTP
   * Tool or something with no runtime path depends on the published version behind it. Guessing
   * here would refuse Calls the runtime can genuinely make, so provisioning resolves them and
   * refuses there instead.
   */
  it("leaves reusable Tool bindings for provisioning to resolve", () => {
    expect(() => assertExecutablePipeline(snapshot({
      reusableTools: [{ toolId: "tool_1", toolVersionId: "tv_1", versionMode: "pinned" }],
    } as Partial<AssistantVersionSnapshot>))).not.toThrow();
  });

  /**
   * A disabled tool is never advertised to the model, so it cannot be called and cannot fail
   * a Call. Refusing admission for one would turn work the runtime can genuinely do away.
   */
  it("ignores a disabled tool it could not otherwise execute", () => {
    expect(() => assertExecutablePipeline(snapshot({
      tools: [{ type: "make", name: "Scenario", description: "", enabled: false }],
    } as Partial<AssistantVersionSnapshot>))).not.toThrow();
  });

  it("reports every unsupported capability at once, not just the first", () => {
    // A caller fixing one provider should not have to discover the next by trying again.
    const error = rejection(snapshot({
      transcriber: { provider: "whisper", model: "m", language: "en-US" },
      voice: { provider: "playht", voiceId: "v", name: "V" },
      tools: [{ type: "ghl", name: "CRM", description: "", enabled: true }],
    } as Partial<AssistantVersionSnapshot>));
    expect(error.details).toMatchObject({
      unsupported: { transcriber: "whisper", voice: "playht", tools: "1" },
    });
  });

  it("carries no customer configuration into the failure detail", () => {
    // This reaches a Call failure reason and provisioning failure message, so it must not
    // become a channel for prompts, tool definitions or anything else the customer wrote.
    const error = rejection(snapshot({
      model: { provider: "groq", model: "secret-model", temperature: 0, systemPrompt: "CONFIDENTIAL PROMPT", firstMessage: "", firstMessageMode: "user-speaks-first" },
      tools: [{ type: "function", name: "charge_card", description: "CONFIDENTIAL", enabled: true, functionName: "charge_card" }],
    } as Partial<AssistantVersionSnapshot>));
    const rendered = JSON.stringify(error.details);
    expect(rendered).not.toContain("CONFIDENTIAL");
    expect(rendered).not.toContain("charge_card");
    expect(rendered).not.toContain("secret-model");
  });

  const rejection_ = rejection;

  it("refuses a fallback voice this deployment has no adapter for", () => {
    // A fallback is reached exactly when the primary has already failed -- the worst possible
    // moment to discover there is no adapter for it. Admission turns that into a Call that
    // never starts, naming the provider.
    const rejection = rejection_(snapshot({
      voice: {
        provider: "acalys", voiceId: "v", name: "V",
        fallbackPlan: { voices: [{ provider: "cartesia", voiceId: "e", name: "E" }] },
      } as never,
    }));
    expect(rejection.details.unsupported).toMatchObject({ voiceFallback: "cartesia" });
    // The primary is fine, so it must not be reported as the problem.
    expect(rejection.details.unsupported).not.toHaveProperty("voice");
  });

  it("accepts a fallback plan this deployment can actually drive", () => {
    expect(() => assertExecutablePipeline(snapshot({
      voice: {
        provider: "acalys", voiceId: "v", name: "V",
        fallbackPlan: { voices: [
          { provider: "openai", voiceId: "shimmer", name: "Shimmer" },
          { provider: "deepgram", voiceId: "aura", name: "Aura" },
        ] },
      } as never,
    }))).not.toThrow();
  });

  it("names every unexecutable fallback once, in a stable order", () => {
    // This reaches a Call failure reason, so it must read the same way twice.
    const rejection = rejection_(snapshot({
      voice: {
        provider: "acalys", voiceId: "v", name: "V",
        fallbackPlan: { voices: [
          { provider: "rime", voiceId: "a", name: "A" },
          { provider: "cartesia", voiceId: "b", name: "B" },
          { provider: "rime", voiceId: "c", name: "C" },
        ] },
      } as never,
    }));
    expect(rejection.details.unsupported).toMatchObject({ voiceFallback: "cartesia,rime" });
  });
});
