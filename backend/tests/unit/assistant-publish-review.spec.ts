import { describe, expect, it } from "vitest";
import { decodeAssistantPublishReview, encodeAssistantPublishReview } from "../../src/modules/assistants/assistant-publish-review.js";

describe("Assistant publish review token", () => {
  const state = {
    v: 1 as const,
    assistantId: "asst_01review",
    draftId: "asstdraft_01review",
    effectiveRevision: 17,
    publishedVersionId: "asstver_01published",
    snapshotHash: "a".repeat(64),
    secretMode: "replace" as const,
  };

  it("round-trips every state dimension that can alter a reviewed publish", () => {
    const token = encodeAssistantPublishReview(state);
    expect(token).not.toContain("{");
    expect(decodeAssistantPublishReview(token)).toEqual(state);
  });

  it("accepts the no-draft/no-published initial-review state", () => {
    const initial = { ...state, draftId: null, publishedVersionId: null, effectiveRevision: 1, secretMode: "inherit" as const };
    expect(decodeAssistantPublishReview(encodeAssistantPublishReview(initial))).toEqual(initial);
  });

  it.each([
    "not-base64-json",
    Buffer.from(JSON.stringify({ ...state, v: 2 })).toString("base64url"),
    Buffer.from(JSON.stringify({ ...state, draftId: undefined })).toString("base64url"),
    Buffer.from(JSON.stringify({ ...state, effectiveRevision: Number.MAX_SAFE_INTEGER + 1 })).toString("base64url"),
    Buffer.from(JSON.stringify({ ...state, snapshotHash: "not-a-sha256" })).toString("base64url"),
    Buffer.from(JSON.stringify({ ...state, secretMode: "unknown" })).toString("base64url"),
  ])("rejects malformed or unsupported state: %s", (token) => {
    expect(decodeAssistantPublishReview(token)).toBeNull();
  });
});
