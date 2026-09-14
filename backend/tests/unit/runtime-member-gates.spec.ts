import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { assertMemberConfigurationPublishable } from "../../src/modules/model-catalog/catalogue-conformance.js";
import {
  assertExecutableMembers, assertExecutablePipeline, executablePipelineIssues,
} from "../../src/modules/runtime/runtime-pipeline-support.js";

/*
 * M2F: every member a Call can reach is judged at admission, not only the entry version. A handoff
 * to a member this deployment cannot run -- or to an inline member carrying configuration no
 * published Assistant may -- must be refused before the Call starts, not discovered mid-call.
 */

function snapshot(overrides: Partial<AssistantVersionSnapshot> = {}): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Member", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" },
    model: { provider: "openai", model: "gpt-4o", temperature: 0.5, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "alloy", name: "Alloy" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
    ...overrides,
  } as AssistantVersionSnapshot;
}

function refusal(run: () => void): ApiError {
  try {
    run();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error("Expected a refusal, but it was accepted.");
}

describe("executable members", () => {
  it("keeps the single-version contract unchanged", () => {
    expect(executablePipelineIssues(snapshot())).toEqual({});
    expect(refusal(() => assertExecutablePipeline(snapshot({ voice: { provider: "cartesia", voiceId: "v", name: "V" } }))).details)
      .toEqual({ unsupported: { voice: "cartesia" } });
  });

  it("accepts a Squad whose every member this deployment can run", () => {
    expect(() => assertExecutableMembers([
      { memberName: "greeter", snapshot: snapshot() },
      { memberName: "billing", snapshot: snapshot({ voice: { provider: "deepgram", voiceId: "thalia", name: "Thalia" } }) },
    ])).not.toThrow();
  });

  it("refuses once, naming every member that cannot run and why", () => {
    const error = refusal(() => assertExecutableMembers([
      { memberName: "greeter", snapshot: snapshot() },
      { memberName: "billing", snapshot: snapshot({ voice: { provider: "cartesia", voiceId: "v", name: "V" } }) },
      {
        memberName: "escalation",
        snapshot: snapshot({ model: { provider: "anthropic", model: "m", temperature: 0.5, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" } }),
      },
    ]));
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe("RUNTIME_PIPELINE_UNSUPPORTED");
    expect(error.details).toEqual({ members: { billing: { voice: "cartesia" }, escalation: { model: "anthropic" } } });
  });
});

describe("an inline member held to the publish gates", () => {
  it("accepts configuration a published Assistant could run", () => {
    expect(() => assertMemberConfigurationPublishable("helper", snapshot())).not.toThrow();
  });

  it.each([
    ["an unlisted model", { model: { provider: "openai", model: "gpt-imaginary", temperature: 0.5, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" } }, "MODEL_NOT_IN_CATALOG"],
    ["a sampling setting out of range", { model: { provider: "openai", model: "gpt-4o", temperature: 3, systemPrompt: "p", firstMessage: "", firstMessageMode: "user-speaks-first" } }, "MODEL_PARAMETER_OUT_OF_RANGE"],
    ["an unlisted Deepgram voice", { voice: { provider: "deepgram", voiceId: "not-a-voice", name: "N" } }, "VOICE_NOT_IN_CATALOG"],
  ])("refuses %s with the publish code and the member named", (_name, over, code) => {
    const error = refusal(() => assertMemberConfigurationPublishable("helper", snapshot(over as Partial<AssistantVersionSnapshot>)));
    expect(error.code).toBe(code);
    expect(error.details).toMatchObject({ member: "helper" });
    expect(error.message).not.toContain("helper");
  });
});
