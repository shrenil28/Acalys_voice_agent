import { describe, expect, it } from "vitest";
import {
  assertRecordingSequence,
  deriveCallArtifactId,
  deriveRecordingOperationKey,
  deriveRecordingSegmentId,
  segmentIdFromOperationKey,
} from "../../src/modules/runtime/recording/recording-identity.js";
import { recordingObjectKey } from "../../src/modules/runtime/recording/recording-storage.js";

const ORG = "org_01hzy3y5qw7kc7m0vp8eyz2g2a";
const CALL = "call_01hzy3y5qw7kc7m0vp8eyz2g2b";

describe("recording identity", () => {
  it("derives the same identity every time, which is what makes crash recovery possible", () => {
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    expect(deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" })).toBe(artifactId);

    const segmentId = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 1 });
    expect(deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 1 })).toBe(segmentId);
  });

  it("produces identities in the same shape as minted ones", () => {
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    const segmentId = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 1 });
    // Crockford base32, lowercase, i/l/o/u excluded -- indistinguishable from a ULID id, so
    // every identifier validator in the platform accepts it without a special case.
    expect(artifactId).toMatch(/^cart_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(segmentId).toMatch(/^crseg_[0-9a-hjkmnp-tv-z]{26}$/);
  });

  it("separates identities that differ in any single component", () => {
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    const ids = new Set([
      deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 1 }),
      deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 2 }),
      deriveRecordingSegmentId({ orgId: `${ORG}x`, callId: CALL, artifactId, sequence: 1 }),
      deriveRecordingSegmentId({ orgId: ORG, callId: `${CALL}x`, artifactId, sequence: 1 }),
      deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId: `${artifactId}x`, sequence: 1 }),
    ]);
    expect(ids.size).toBe(5);
  });

  it("does not let a boundary between components be forged", () => {
    // Without a separator, ("ab", "c") and ("a", "bc") would derive the same identity, so one
    // organization could be handed another's segment identity.
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    const left = deriveRecordingSegmentId({ orgId: "org_ab", callId: "c", artifactId, sequence: 1 });
    const right = deriveRecordingSegmentId({ orgId: "org_a", callId: "bc", artifactId, sequence: 1 });
    expect(left).not.toBe(right);
  });

  it("round-trips between a segment identity and its operation key", () => {
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    const segmentId = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 3 });
    const operationKey = deriveRecordingOperationKey(segmentId);
    expect(segmentIdFromOperationKey(operationKey)).toBe(segmentId);
  });

  it("refuses to mint an operation key from anything that is not a derived segment identity", () => {
    expect(() => deriveRecordingOperationKey("crseg_not-a-real-identity")).toThrow(/derived segment identity/);
    expect(() => deriveRecordingOperationKey("rts_01hzy3y5qw7kc7m0vp8eyz2g2a")).toThrow(/derived segment identity/);
    expect(() => segmentIdFromOperationKey("egress-12345")).toThrow(/Acalys recording operation key/);
  });

  it("rejects identity components that could break the separator", () => {
    expect(() => deriveCallArtifactId({ orgId: "org with space", callId: CALL, kind: "recording" }))
      .toThrow(/non-empty strings/);
    expect(() => deriveCallArtifactId({ orgId: "", callId: CALL, kind: "recording" }))
      .toThrow(/non-empty strings/);
  });

  it("bounds the segment sequence to what the database will store", () => {
    expect(() => assertRecordingSequence(0)).toThrow(/between 1 and 10000/);
    expect(() => assertRecordingSequence(10_001)).toThrow(/between 1 and 10000/);
    expect(() => assertRecordingSequence(1.5)).toThrow(/between 1 and 10000/);
    expect(() => assertRecordingSequence(1)).not.toThrow();
  });

  it("puts the segment identity, and nothing mutable, in the storage object key", () => {
    const artifactId = deriveCallArtifactId({ orgId: ORG, callId: CALL, kind: "recording" });
    const segmentId = deriveRecordingSegmentId({ orgId: ORG, callId: CALL, artifactId, sequence: 1 });
    const key = recordingObjectKey({ organizationId: ORG, callId: CALL, segmentId, format: "ogg" });

    expect(key).toBe(`recordings/${ORG}/${CALL}/${segmentId}.ogg`);
    // A rename must never change the key an in-flight recording is being written to, so no
    // Assistant, Squad or member name may appear in it.
    expect(key).not.toMatch(/[A-Z ]/);
  });

  it("refuses to build an object key from anything that could escape the prefix", () => {
    expect(() => recordingObjectKey({
      organizationId: "../../etc",
      callId: CALL,
      segmentId: "crseg_00000000000000000000000001",
      format: "ogg",
    })).toThrow(/not a safe identifier/);
  });
});
