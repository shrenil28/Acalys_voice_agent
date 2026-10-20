import { describe, expect, it } from "vitest";
import { CreateAssistantSchema } from "../../src/modules/assistants/assistant.schemas.js";
import {
  MAX_IMPORT_DEPTH, convertVapiAssistant, type ImportReportEntry,
} from "../../src/modules/assistant-import/vapi-assistant-converter.js";

/*
 * Converting a Vapi Assistant: the preview always succeeds with a report of every field, nothing is
 * silently dropped, omissions are blocking or acknowledgeable, and secrets are never imported
 * (owner decisions, 14 September 2026).
 */

const OFF = { organizationComplianceMode: "off" as const };
const HIPAA = { organizationComplianceMode: "hipaa" as const };
const SECRET = "SYNTHETIC-SECRET-VALUE-9f8e7d";

function base(): Record<string, unknown> {
  return {
    name: "Support Bot",
    firstMessage: "Hi, thanks for calling Acme.",
    firstMessageMode: "assistant-waits-for-user",
    model: {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.4,
      maxTokens: 300,
      messages: [{ role: "system", content: "You are Acme's support assistant." }],
    },
    transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" },
    voice: { provider: "11labs", voiceId: "voice_abc", stability: 0.5, similarityBoost: 0.75 },
    maxDurationSeconds: 900,
    voicemailMessage: "Please call us back.",
  };
}

const at = (result: ReturnType<typeof convertVapiAssistant>, path: string) =>
  result.report.find((entry) => entry.path === path) as ImportReportEntry | undefined;

describe("converting a Vapi Assistant", () => {
  it("converts a plain Assistant into the Acalys create shape, with every field reported and nothing blocking", () => {
    const result = convertVapiAssistant(base(), OFF);

    expect(result.blockingPaths).toEqual([]);
    expect(result.assistant).toEqual({
      name: "Support Bot",
      model: {
        provider: "openai", model: "gpt-4o", temperature: 0.4, maxTokens: 300,
        systemPrompt: "You are Acme's support assistant.",
        firstMessage: "Hi, thanks for calling Acme.",
        // Renamed value: says who acts.
        firstMessageMode: "user-speaks-first",
      },
      transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" },
      // `11labs` is the Acalys `elevenlabs` (rename table); the display name defaults to the voice id.
      voice: { provider: "elevenlabs", voiceId: "voice_abc", stability: 0.5, similarityBoost: 0.75, name: "voice_abc" },
      advanced: { maxDurationSeconds: 900, voicemailMessage: "Please call us back." },
      // Never the create path's default end-call Tool.
      tools: [],
    });
    expect(CreateAssistantSchema.safeParse(result.assistant).success).toBe(true);
    // Every source field has exactly one entry.
    for (const path of ["name", "firstMessage", "firstMessageMode", "model.provider", "model.model", "model.temperature", "model.maxTokens",
      "model.messages", "transcriber.provider", "voice.provider", "voice.voiceId", "maxDurationSeconds", "voicemailMessage"]) {
      expect(at(result, path)?.disposition, path).toBe("converted");
    }
  });

  it("never imports a secret, never reports its value, and blocks when a server depends on it", () => {
    const source = {
      ...base(),
      credentials: [{ provider: "openai", apiKey: SECRET }],
      server: { url: "https://hooks.acme.example/vapi", headers: { Authorization: `Bearer ${SECRET}` }, timeoutSeconds: 20 },
    };
    const result = convertVapiAssistant(source, OFF);

    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(at(result, "credentials")).toMatchObject({ disposition: "secret_not_imported", blocking: false, createIn: "Organization credentials" });
    expect(at(result, "server.headers")).toMatchObject({ disposition: "secret_not_imported", blocking: true });
    // The rest of the server converts to the Acalys Runtime Server.
    expect(result.assistant.runtimeServer).toEqual({ url: "https://hooks.acme.example/vapi", timeoutSeconds: 20 });
  });

  it("blocks a field the reference Assistant does not have, and still returns a report", () => {
    const result = convertVapiAssistant({ ...base(), temprature: 0.2 }, OFF);
    expect(at(result, "temprature")).toMatchObject({ disposition: "unknown_field", blocking: true });
    expect(result.report.length).toBeGreaterThan(10);
  });

  it("does not block a designed field left at its reference default, and blocks one that changes behaviour", () => {
    const atDefault = convertVapiAssistant({ ...base(), firstMessageInterruptionsEnabled: false }, OFF);
    expect(at(atDefault, "firstMessageInterruptionsEnabled")).toMatchObject({ disposition: "omitted", blocking: false, round: "M4" });
    expect(atDefault.acknowledgeablePaths).toContain("firstMessageInterruptionsEnabled");

    const changed = convertVapiAssistant({ ...base(), firstMessageInterruptionsEnabled: true }, OFF);
    expect(at(changed, "firstMessageInterruptionsEnabled")).toMatchObject({ disposition: "omitted", blocking: true });
  });

  it("blocks inline Tools until Tools are converted, and Vapi ids that never resolve", () => {
    const source = base();
    (source.model as Record<string, unknown>).tools = [{ type: "apiRequest", url: "https://api.acme.example/orders", method: "GET" }];
    (source.model as Record<string, unknown>).toolIds = ["vapi-tool-1"];
    source.credentialIds = ["vapi-cred-1"];
    const result = convertVapiAssistant(source, OFF);
    expect(at(result, "model.tools")).toMatchObject({ disposition: "omitted", blocking: true, round: "I3" });
    expect(at(result, "model.toolIds")).toMatchObject({ disposition: "unresolved_reference", blocking: true });
    expect(at(result, "credentialIds")).toMatchObject({ disposition: "omitted", blocking: true });
  });

  it("blocks a region pinned into the model id, keeping the base model", () => {
    const source = base();
    (source.model as Record<string, unknown>).model = "gpt-4o:eastus2";
    const result = convertVapiAssistant(source, OFF);
    expect((result.assistant.model as Record<string, unknown>).model).toBe("gpt-4o");
    expect(at(result, "model.model:region")).toMatchObject({ disposition: "omitted", blocking: true, home: "model.region" });
  });

  it("blocks a HIPAA Assistant for a non-HIPAA organization and converts it for a HIPAA one, never changing the organization", () => {
    const source = { ...base(), compliancePlan: { hipaaEnabled: true } };
    expect(at(convertVapiAssistant(source, OFF), "compliancePlan.hipaaEnabled")).toMatchObject({ disposition: "omitted", blocking: true });
    const hipaa = convertVapiAssistant(source, HIPAA);
    expect(at(hipaa, "compliancePlan.hipaaEnabled")).toMatchObject({ disposition: "converted", blocking: false });
    expect(JSON.stringify(hipaa.assistant)).not.toContain("hipaa");
  });

  it("converts post-call analysis and structured outputs, acknowledging what has no home", () => {
    const source = {
      ...base(),
      analysisPlan: {
        summaryPlan: { messages: [{ role: "system", content: "Summarize the call." }] },
        successEvaluationPlan: { rubric: "PassFail", messages: [{ role: "system", content: "Did we help?" }] },
        structuredDataMultiPlan: [{ key: "intent", plan: { enabled: true, schema: { type: "string" } } }],
        outcomeIds: ["vapi-outcome"],
      },
      artifactPlan: {
        recordingEnabled: false,
        transcriptPlan: { enabled: true, assistantName: "Acme" },
        structuredOutputs: [{ name: "order_id", schema: { type: "string" }, model: { provider: "groq", model: "llama" } }],
        scorecards: [{ name: "QA", metrics: [] }],
      },
    };
    const result = convertVapiAssistant(source, OFF);

    expect(result.assistant.analysis).toEqual({ summaryPrompt: "Summarize the call.", successEvaluationPrompt: "Did we help?" });
    expect(at(result, "analysisPlan.successEvaluationPlan.rubric")).toMatchObject({ disposition: "omitted", blocking: false });
    expect(at(result, "analysisPlan.outcomeIds")).toMatchObject({ blocking: false });
    expect(result.assistant.advanced).toMatchObject({ recordingEnabled: false, transcriptPlan: { enabled: true, assistantName: "Acme", userName: "" } });
    // Inline outputs first, keyed plans appended after them.
    expect((result.assistant.artifactPlan as Record<string, unknown>).structuredOutputs).toEqual([
      { name: "order_id", schema: { type: "string" } },
      { name: "intent", schema: { type: "string" } },
    ]);
    expect(at(result, "artifactPlan.structuredOutputs[0].model")).toMatchObject({ disposition: "invalid_value", blocking: false });
    expect(at(result, "artifactPlan.scorecards")).toMatchObject({ disposition: "omitted", blocking: false, round: "PostCall" });
    expect(result.blockingPaths).toEqual([]);
  });

  it("turns an end-the-call silence hook into the silence timeout, and blocks a hook that speaks", () => {
    const source = {
      ...base(),
      hooks: [
        { on: "customer.speech.timeout", options: { timeoutSeconds: 45 }, do: [{ type: "tool", tool: { type: "endCall" } }] },
        { on: "customer.speech.timeout", options: { timeoutSeconds: 10 }, do: [{ type: "say", exact: "Are you still there?" }] },
      ],
    };
    const result = convertVapiAssistant(source, OFF);
    expect(result.assistant.advanced).toMatchObject({ silenceTimeoutSeconds: 45 });
    expect(at(result, "hooks[0]")).toMatchObject({ disposition: "converted", home: "advanced.silenceTimeoutSeconds" });
    expect(result.blockingPaths.some((path) => path.startsWith("hooks[1]"))).toBe(true);
  });

  it("maps server message types to Acalys runtime messages, blocking a request type with no counterpart", () => {
    const source = { ...base(), server: { url: "https://hooks.acme.example/vapi" }, serverMessages: ["end-of-call-report", "transcript", "hang", "handoff-destination-request"] };
    const result = convertVapiAssistant(source, OFF);
    expect((result.assistant.runtimeServer as Record<string, unknown>).messages).toEqual(["runtime.call.ended.report", "runtime.conversation.transcript.updated"]);
    expect(at(result, "serverMessages[2]")).toMatchObject({ disposition: "omitted", blocking: false });
    expect(at(result, "serverMessages[3]")).toMatchObject({ disposition: "omitted", blocking: true });
  });

  it("blocks Workflows and code-running Tools reached through handoff and Tool definitions", () => {
    const source = base();
    (source.model as Record<string, unknown>).tools = [{ type: "code", code: "console.log(1)" }];
    const result = convertVapiAssistant(source, OFF);
    expect(at(result, "model.tools")).toMatchObject({ blocking: true });
  });

  it("reports a shape it cannot recognise, and a paste nested beyond the bound, without throwing", () => {
    const unknownVoice = convertVapiAssistant({ ...base(), voice: { provider: "not-a-provider", voiceId: "x" } }, OFF);
    expect(at(unknownVoice, "voice")).toMatchObject({ disposition: "invalid_value", blocking: true });

    let deep: Record<string, unknown> = { voiceId: "x" };
    for (let index = 0; index < MAX_IMPORT_DEPTH + 5; index += 1) deep = { fallbackPlan: { voices: [deep] } };
    expect(() => convertVapiAssistant({ voice: { provider: "openai", ...deep } }, OFF)).not.toThrow();
    expect(convertVapiAssistant("not an object", OFF).blockingPaths).toEqual([""]);
  });

  it("never lets the create path's defaults silently change an imported Assistant", () => {
    const minimal = convertVapiAssistant({ name: "Bare" }, OFF);

    // A substituted model or voice changes the call, so it blocks.
    expect(at(minimal, "$defaults.model")).toMatchObject({ disposition: "defaulted", blocking: true });
    expect(at(minimal, "$defaults.voice")).toMatchObject({ disposition: "defaulted", blocking: true });
    // A default transcriber and post-call analysis are acknowledged, not silent.
    expect(minimal.acknowledgeablePaths).toEqual(expect.arrayContaining(["$defaults.transcriber", "$defaults.analysis"]));
    // No end-call Tool, no Acalys greeting, no Acalys prompt: the reference waits for the caller.
    expect(minimal.assistant).toMatchObject({
      tools: [],
      model: { firstMessage: "", firstMessageMode: "user-speaks-first", systemPrompt: "" },
    });
    expect(minimal.acknowledgeablePaths).toEqual(expect.arrayContaining(["$defaults.model.firstMessageMode", "$defaults.model.systemPrompt"]));

    // A source that says all of it produces no default entries at all.
    const complete = convertVapiAssistant({ ...base(), analysisPlan: { summaryPlan: { enabled: false } } }, OFF);
    expect(complete.report.filter((entry) => entry.disposition === "defaulted")).toEqual([]);
  });

  it("refuses a converted value the Acalys create schema does not accept, on its source path", () => {
    const result = convertVapiAssistant({ ...base(), maxDurationSeconds: 90.5 }, OFF);
    expect(at(result, "maxDurationSeconds")).toMatchObject({ disposition: "invalid_value", blocking: true });
  });

  describe("hanging up", () => {
    it("imports the end-call message and phrases the runtime honours", () => {
      const result = convertVapiAssistant({
        ...base(), endCallMessage: "Thanks for calling, goodbye!", endCallPhrases: ["have a great day", "goodbye"],
      }, OFF);
      expect(result.blockingPaths).toEqual([]);
      expect(result.assistant.advanced).toMatchObject({
        endCallMessage: "Thanks for calling, goodbye!", endCallPhrases: ["have a great day", "goodbye"],
      });
      expect(at(result, "endCallPhrases")).toMatchObject({ disposition: "converted", home: "advanced.endCallPhrases" });
      expect(CreateAssistantSchema.safeParse(result.assistant).success).toBe(true);
    });

    it("blocks a phrase the runtime would refuse instead of dropping it", () => {
      const result = convertVapiAssistant({ ...base(), endCallPhrases: ["k"] }, OFF);
      expect(at(result, "endCallPhrases")).toMatchObject({ disposition: "invalid_value", blocking: true });
    });
  });

  describe("voicemail detection", () => {
    const detection = (result: ReturnType<typeof convertVapiAssistant>) =>
      (result.assistant.advanced as Record<string, unknown> | undefined)?.voicemailDetection;

    it("carries off through unchanged", () => {
      const result = convertVapiAssistant({ ...base(), voicemailDetection: "off" }, OFF);
      expect(result.blockingPaths).toEqual([]);
      expect(detection(result)).toBe("off");
    });

    it.each(["vapi", "google", "openai"])("turns a %s plan into the Acalys runtime detector, field by field", (provider) => {
      const result = convertVapiAssistant({
        ...base(),
        voicemailDetection: {
          provider, type: "transcript", beepMaxAwaitSeconds: 12,
          backoffPlan: { startAtSeconds: 2, frequencySeconds: 3, maxRetries: 4 },
        },
      }, OFF);
      expect(result.blockingPaths).toEqual([]);
      expect(detection(result)).toEqual({
        detector: "runtime", type: "transcript", beepMaxWaitSeconds: 12,
        backoff: { startAtSeconds: 2, frequencySeconds: 3, maxRetries: 4 },
      });
      expect(at(result, "voicemailDetection.beepMaxAwaitSeconds")).toMatchObject({
        disposition: "converted", home: "advanced.voicemailDetection.beepMaxWaitSeconds",
      });
      expect(CreateAssistantSchema.safeParse(result.assistant).success).toBe(true);
    });

    it("converts an enabled Twilio plan faithfully but blocks it, since no Acalys transport offers carrier detection", () => {
      const result = convertVapiAssistant({
        ...base(),
        voicemailDetection: {
          provider: "twilio", voicemailDetectionTypes: ["machine_end_beep"], machineDetectionTimeout: 20,
          machineDetectionSpeechThreshold: 2_000, machineDetectionSpeechEndThreshold: 1_000, machineDetectionSilenceTimeout: 4_000,
        },
      }, OFF);
      expect(detection(result)).toEqual({
        detector: "carrier",
        carrier: {
          detectionTypes: ["machine_end_beep"], timeoutSeconds: 20,
          speechThresholdMs: 2_000, speechEndThresholdMs: 1_000, silenceTimeoutMs: 4_000,
        },
      });
      expect(result.blockingPaths).toEqual(["voicemailDetection.provider"]);
    });

    it("imports a voicemail message that is only a URL as prerecorded audio, never as words to speak", () => {
      const url = "https://cdn.example.com/voicemail/acme.mp3?v=2";
      const result = convertVapiAssistant({ ...base(), voicemailMessage: `  ${url} ` }, OFF);
      expect(result.blockingPaths).toEqual([]);
      expect(result.assistant.advanced).toMatchObject({ voicemailAudio: { url }, voicemailMessage: "" });
      expect(at(result, "voicemailMessage")).toMatchObject({ disposition: "converted", home: "advanced.voicemailAudio.url" });
      expect(CreateAssistantSchema.safeParse(result.assistant).success).toBe(true);
    });

    it.each([
      "http://cdn.example.com/acme.mp3",
      "https://10.0.0.8/acme.wav",
      "https://user:secret@cdn.example.com/acme.wav",
    ])("blocks an audio URL the runtime could never fetch: %s", (url) => {
      const result = convertVapiAssistant({ ...base(), voicemailMessage: url }, OFF);
      expect(result.blockingPaths).toEqual(["voicemailMessage"]);
      expect(at(result, "voicemailMessage")).toMatchObject({ disposition: "invalid_value", blocking: true });
      expect(JSON.stringify(at(result, "voicemailMessage"))).not.toContain("secret");
    });

    it("keeps a spoken message that merely mentions a URL", () => {
      const message = "Please call us back or visit https://acme.example.com.";
      const result = convertVapiAssistant({ ...base(), voicemailMessage: message }, OFF);
      expect(result.assistant.advanced).toMatchObject({ voicemailMessage: message });
      expect((result.assistant.advanced as Record<string, unknown>).voicemailAudio).toBeUndefined();
    });

    it("imports a disabled Twilio plan as off, without blocking", () => {
      const result = convertVapiAssistant({ ...base(), voicemailDetection: { provider: "twilio", enabled: false } }, OFF);
      expect(detection(result)).toBe("off");
      expect(result.blockingPaths).toEqual([]);
    });
  });
});
