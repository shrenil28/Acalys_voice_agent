import { ApiError } from "../../common/errors/api-error.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { AssistantVersionSnapshotSchema, type AssistantVersionSnapshot } from "./assistant-version.schemas.js";

export type StoredAssistantVersionSnapshot = {
  id: string;
  snapshot: unknown;
  snapshotHash: string;
};

export function assistantVersionSnapshotHash(snapshot: AssistantVersionSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

/** Validate both the stored JSON schema and its immutable content hash before runtime use. */
export function verifyAssistantVersionSnapshot(row: StoredAssistantVersionSnapshot): AssistantVersionSnapshot {
  let snapshot: AssistantVersionSnapshot;
  try {
    snapshot = AssistantVersionSnapshotSchema.parse(row.snapshot);
  } catch (cause) {
    throw new ApiError(500, "ASSISTANT_VERSION_SNAPSHOT_INVALID", "Stored assistant version snapshot is invalid.", {
      versionId: row.id,
      cause: cause instanceof Error ? cause.message : "schema validation failed",
    });
  }
  if (assistantVersionSnapshotHash(snapshot) !== row.snapshotHash) {
    throw new ApiError(500, "ASSISTANT_VERSION_INTEGRITY_FAILED", "Stored assistant version failed its integrity check.", {
      versionId: row.id,
    });
  }
  return snapshot;
}
