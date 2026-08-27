import { ApiError } from "../../common/errors/api-error.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { ToolVersionSnapshotSchema, type ToolVersionSnapshot } from "./tool-version.schemas.js";

/**
 * Integrity for immutable published Tool versions.
 *
 * Shared rather than private to the version service because the runtime has to make exactly
 * the same judgement before executing one. Two implementations of "is this snapshot the one
 * that was published" is how a tampered row ends up accepted on the path that matters most.
 */

export function toolVersionSnapshotHash(snapshot: ToolVersionSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

export function toolVersionHeaderAad(orgId: string, toolId: string, versionId: string, headerId: string): string {
  return `acalys:tool-version-header:${orgId}:${toolId}:${versionId}:${headerId}:value`;
}

/**
 * Parses and integrity-checks one stored version row.
 *
 * A hash mismatch is a 500, not a validation error: the row was written by this system and
 * should never disagree with itself, so disagreeing means the stored history was altered
 * underneath us and nothing downstream should act on it.
 */
export function verifyToolVersionSnapshot(row: { id: string; snapshot: unknown; snapshotHash: string }): ToolVersionSnapshot {
  let snapshot: ToolVersionSnapshot;
  try {
    snapshot = ToolVersionSnapshotSchema.parse(row.snapshot);
  } catch (cause) {
    throw new ApiError(500, "TOOL_VERSION_SNAPSHOT_INVALID", "Stored tool version snapshot is invalid.", {
      versionId: row.id,
      cause: cause instanceof Error ? cause.message : "schema validation failed",
    });
  }
  if (toolVersionSnapshotHash(snapshot) !== row.snapshotHash) {
    throw new ApiError(500, "TOOL_VERSION_INTEGRITY_FAILED", "Stored tool version failed its integrity check.", {
      versionId: row.id,
    });
  }
  return snapshot;
}

/**
 * Binds a stored encrypted header to the version that published it.
 *
 * The immutable snapshot records this hash per header. If the stored envelope no longer
 * matches, the secret in the database is not the one that was published -- so a header could
 * have been swapped underneath a frozen version without changing the version itself.
 */
export function toolVersionEnvelopeHash(value: {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}): string {
  return sha256Hex(canonicalJson({
    ciphertext: value.ciphertext,
    iv: value.iv,
    tag: value.tag,
    keyVersion: value.keyVersion,
  }));
}
