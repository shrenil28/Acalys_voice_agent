import { describe, expect, it } from "vitest";
import {
  deriveEffectiveTranscriptPlan,
  resolveSpeakerLabel,
} from "../../src/modules/runtime/transcript/transcript-plan.js";
import {
  assertExecutionAttempt,
  assertMessageOrdinal,
  deriveArtifactMessageId,
} from "../../src/modules/runtime/transcript/transcript-identity.js";
import { DEFAULT_ADVANCED } from "../../src/modules/assistants/assistant.defaults.js";

const VERSION_ID = "asstv_01hzy3y5qw7kc7m0vp8eyz2g2a";

function snapshot(transcriptPlan?: { enabled: boolean; assistantName: string; userName: string }): any {
  const advanced: Record<string, unknown> = { ...DEFAULT_ADVANCED };
  delete advanced.serverUrlSecret;
  delete advanced.transcriptPlan;
  return { advanced: { ...advanced, ...(transcriptPlan ? { transcriptPlan } : {}) } };
}

describe("effective transcript plan", () => {
  it("honours a plan that disables capture", () => {
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: VERSION_ID,
      snapshot: snapshot({ enabled: false, assistantName: "", userName: "" }),
    });
    expect(plan.enabled).toBe(false);
    expect(plan.evidence.source).toBe("admitted_assistant_version");
  });

  it("upcasts a snapshot published before transcript plans existed", () => {
    // Those Calls ran with no way to disable capture, so enabled is what they were actually
    // running under. Anything else would rewrite history to be more private than it was.
    const plan = deriveEffectiveTranscriptPlan({ assistantVersionId: VERSION_ID, snapshot: snapshot() });
    expect(plan.enabled).toBe(true);
    expect(plan.evidence.source).toBe("upcast_default");
    expect(plan.assistantName).toBe("AI");
    expect(plan.userName).toBe("User");
  });

  it("treats an empty configured name as no opinion rather than an empty label", () => {
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: VERSION_ID,
      snapshot: snapshot({ enabled: true, assistantName: "   ", userName: "" }),
    });
    expect(plan.assistantName).toBe("AI");
    expect(plan.userName).toBe("User");
  });

  it("bounds a speaker label to what the durable column accepts", () => {
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: VERSION_ID,
      snapshot: snapshot({ enabled: true, assistantName: "N".repeat(400), userName: "Guest" }),
    });
    expect(plan.assistantName).toHaveLength(256);
  });

  it("gives tool and system messages no speaker at all", () => {
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: VERSION_ID,
      snapshot: snapshot({ enabled: true, assistantName: "Concierge", userName: "Guest" }),
    });
    expect(resolveSpeakerLabel(plan, "user")).toBe("Guest");
    expect(resolveSpeakerLabel(plan, "assistant")).toBe("Concierge");
    // Labelling these would put words in a participant's mouth in every rendering.
    expect(resolveSpeakerLabel(plan, "tool")).toBeNull();
    expect(resolveSpeakerLabel(plan, "system")).toBeNull();
  });

  it("treats a non-boolean enabled value as disabled", () => {
    // Fail closed. A damaged or hand-edited row must not be read as permission to retain.
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: VERSION_ID,
      snapshot: snapshot({ enabled: "yes" as unknown as boolean, assistantName: "", userName: "" }),
    });
    expect(plan.enabled).toBe(false);
  });
});

describe("artifact message identity", () => {
  const base = { orgId: "org_a", callId: "call_a", executionAttempt: 1, ordinal: 1 };

  it("derives the same identity for the same logical message", () => {
    expect(deriveArtifactMessageId(base)).toBe(deriveArtifactMessageId({ ...base }));
    expect(deriveArtifactMessageId(base)).toMatch(/^cmsg_[0-9a-hjkmnp-tv-z]{26}$/);
  });

  it("separates every component of the tuple", () => {
    const ids = new Set([
      deriveArtifactMessageId(base),
      deriveArtifactMessageId({ ...base, ordinal: 2 }),
      deriveArtifactMessageId({ ...base, executionAttempt: 2 }),
      deriveArtifactMessageId({ ...base, callId: "call_b" }),
      deriveArtifactMessageId({ ...base, orgId: "org_b" }),
    ]);
    expect(ids.size).toBe(5);
  });

  it("does not derive identity from content", () => {
    // Two callers both saying "Okay." must be two messages. A content-derived identity would
    // collapse the second into the first and lose a real turn while looking like it worked.
    expect(deriveArtifactMessageId({ ...base, ordinal: 1 }))
      .not.toBe(deriveArtifactMessageId({ ...base, ordinal: 2 }));
  });

  it("bounds ordinals and attempts to what the database will store", () => {
    expect(() => assertMessageOrdinal(0)).toThrow(/between 1 and 1000000/);
    expect(() => assertMessageOrdinal(1_000_001)).toThrow(/between 1 and 1000000/);
    expect(() => assertExecutionAttempt(0)).toThrow(/between 1 and 1000/);
    expect(() => assertExecutionAttempt(1_001)).toThrow(/between 1 and 1000/);
  });
});
