export type AssistantPublishReviewState = {
  v: 1;
  assistantId: string;
  /** Bind to the exact per-user draft identity, not only its numeric revision. */
  draftId: string | null;
  effectiveRevision: number;
  publishedVersionId: string | null;
  snapshotHash: string;
  /** Operational secret bytes are excluded from snapshots, so bind their publish intent separately. */
  secretMode: "inherit" | "replace" | "clear";
};

/**
 * Opaque precondition token used only to prove that a normal Dashboard Publish is committing the
 * exact draft/current-baseline pair the user reviewed. It is not an authorization credential, so
 * it need not be secret or signed; the server parses and compares every field to authoritative
 * state. Quick Publish intentionally omits this token.
 */
export function encodeAssistantPublishReview(state: AssistantPublishReviewState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

export function decodeAssistantPublishReview(token: string): AssistantPublishReviewState | null {
  try {
    const value = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Partial<AssistantPublishReviewState>;
    if (
      value.v !== 1
      || typeof value.assistantId !== "string"
      || (value.draftId !== null && typeof value.draftId !== "string")
      || !Number.isSafeInteger(value.effectiveRevision)
      || (value.publishedVersionId !== null && typeof value.publishedVersionId !== "string")
      || typeof value.snapshotHash !== "string"
      || !/^[0-9a-f]{64}$/.test(value.snapshotHash)
      || !["inherit", "replace", "clear"].includes(value.secretMode as string)
    ) return null;
    return value as AssistantPublishReviewState;
  } catch {
    return null;
  }
}
