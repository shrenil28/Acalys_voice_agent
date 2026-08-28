import { describe, expect, it } from "vitest";
import {
  AssistantVersionSnapshotSchema,
  liveAdvancedFromSnapshot,
} from "../../src/modules/assistants/assistant-version.schemas.js";
import { assistantVersionSnapshotHash, verifyAssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version-integrity.js";
import { AdvancedConfigSchema } from "../../src/modules/assistants/assistant.schemas.js";
import { DEFAULT_ADVANCED, DEFAULT_ANALYSIS, DEFAULT_MODEL, DEFAULT_TRANSCRIBER, DEFAULT_VOICE } from "../../src/modules/assistants/assistant.defaults.js";

/**
 * Adding `transcriptPlan` must not make a single historical Assistant version unreadable.
 *
 * A version snapshot is immutable and its stored hash covers exactly the JSON that was
 * published. A Zod `.default()` on the new field would inject the key while parsing, change the
 * canonical form, and fail the integrity check on every version published before transcript
 * plans existed -- taking every Call pinned to one of them down with it. This is the guard that
 * keeps that from being reintroduced.
 */
function legacySnapshot(): Record<string, unknown> {
  const advanced: Record<string, unknown> = { ...DEFAULT_ADVANCED };
  delete advanced.serverUrlSecret;
  delete advanced.transcriptPlan;
  return {
    schemaVersion: 2,
    name: "Legacy assistant",
    transcriber: DEFAULT_TRANSCRIBER,
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    tools: [],
    analysis: DEFAULT_ANALYSIS,
    advanced,
    reusableTools: [],
    files: [],
  };
}

describe("transcript plan snapshot compatibility", () => {
  it("does not inject the key into a snapshot that never had it", () => {
    const parsed = AssistantVersionSnapshotSchema.parse(legacySnapshot());
    // The absence has to SURVIVE parsing. If it did not, the canonical form would change.
    expect("transcriptPlan" in parsed.advanced).toBe(false);
  });

  it("leaves a historical snapshot's content hash unchanged", () => {
    const raw = legacySnapshot();
    const parsed = AssistantVersionSnapshotSchema.parse(raw);
    const hash = assistantVersionSnapshotHash(parsed);

    // Exactly what the runtime does before every Call: schema, then integrity.
    expect(() => verifyAssistantVersionSnapshot({ id: "asstv_legacy", snapshot: raw, snapshotHash: hash }))
      .not.toThrow();
  });

  it("requires a concrete plan on live configuration", () => {
    // Live config is what the editor renders and what publishing freezes, so it may never be
    // ambiguous -- unlike a snapshot, which may legitimately predate the field.
    const advanced: Record<string, unknown> = { ...DEFAULT_ADVANCED, serverUrlSecret: "" };
    delete advanced.transcriptPlan;
    expect(AdvancedConfigSchema.safeParse(advanced).success).toBe(false);
    expect(AdvancedConfigSchema.safeParse({ ...DEFAULT_ADVANCED, serverUrlSecret: "" }).success).toBe(true);
  });

  it("upcasts at the one boundary where snapshot content becomes live configuration", () => {
    const parsed = AssistantVersionSnapshotSchema.parse(legacySnapshot());
    const live = liveAdvancedFromSnapshot(parsed.advanced);
    expect(live.transcriptPlan).toEqual({ enabled: true, assistantName: "", userName: "" });
    // And it does not disturb a snapshot that already carries one.
    const carried = liveAdvancedFromSnapshot({
      ...parsed.advanced,
      transcriptPlan: { enabled: false, assistantName: "Payments", userName: "Caller" },
    });
    expect(carried.transcriptPlan).toEqual({ enabled: false, assistantName: "Payments", userName: "Caller" });
  });
});
