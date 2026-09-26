import { describe, expect, it } from "vitest";
import { AdvancedConfigSchema, VoicemailDetectionSchema } from "../../src/modules/assistants/assistant.schemas.js";
import { liveAdvancedFromSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { assertVoicemailDetectionPublishable } from "../../src/modules/assistants/voicemail-detection-publish.js";

describe("voicemail detection configuration", () => {
  it("defaults to off and fills a runtime plan with the reference defaults", () => {
    expect(VoicemailDetectionSchema.parse("off")).toBe("off");
    expect(VoicemailDetectionSchema.parse({ detector: "runtime" })).toEqual({
      detector: "runtime", type: "audio", beepMaxWaitSeconds: 30,
      backoff: { startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 },
    });
    expect(VoicemailDetectionSchema.parse({ detector: "carrier" })).toMatchObject({
      carrier: { detectionTypes: ["machine_end_beep", "machine_end_silence"], timeoutSeconds: 30 },
    });
  });

  it("enforces the reference bounds and refuses fields from another detector", () => {
    for (const invalid of [
      { detector: "runtime", beepMaxWaitSeconds: 61 },
      { detector: "runtime", beepMaxWaitSeconds: -1 },
      { detector: "runtime", backoff: { frequencySeconds: 2 } },
      { detector: "runtime", type: "video" },
      { detector: "runtime", carrier: {} },
      { detector: "carrier", type: "audio" },
      { detector: "carrier", carrier: { detectionTypes: [] } },
      { detector: "google" },
      "on",
    ]) {
      expect(VoicemailDetectionSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it("upcasts historical snapshots and live rows written before the field existed to off", () => {
    expect(liveAdvancedFromSnapshot({} as never).voicemailDetection).toBe("off");
    const live = AdvancedConfigSchema.parse({
      silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off", recordingEnabled: false,
      transcriptPlan: { enabled: true, assistantName: "", userName: "" }, loggingEnabled: true,
      privacyMode: false, serverUrlSecret: "",
    });
    expect(live.voicemailDetection).toBe("off");
  });

  it("publishes the runtime detector and refuses the carrier one this deployment cannot run", () => {
    expect(() => assertVoicemailDetectionPublishable({ advanced: {} })).not.toThrow();
    expect(() => assertVoicemailDetectionPublishable({ advanced: { voicemailDetection: "off" } })).not.toThrow();
    expect(() => assertVoicemailDetectionPublishable({
      advanced: { voicemailDetection: VoicemailDetectionSchema.parse({ detector: "runtime" }) },
    })).not.toThrow();
    expect(() => assertVoicemailDetectionPublishable({
      advanced: { voicemailDetection: VoicemailDetectionSchema.parse({ detector: "carrier" }) },
    })).toThrow(expect.objectContaining({ code: "VOICEMAIL_DETECTOR_UNAVAILABLE" }));
  });
});
