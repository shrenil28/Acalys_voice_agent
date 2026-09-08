import type { AssistantVersionSnapshot } from "./assistant-version.schemas.js";
import { diffJson } from "../../common/versioning/structural-diff.js";
import type {
  StructuralChange,
  StructuralChangeKind,
  StructuralDiffWarning,
} from "../../common/versioning/structural-diff.js";

/**
 * Assistant-specific reduction to comparable form. The traversal itself is shared with every
 * other versioned resource so the Dashboard renders one change shape.
 */

export type AssistantVersionChangeKind = StructuralChangeKind;
export type AssistantVersionChange = StructuralChange;
export type AssistantVersionDiffWarning = StructuralDiffWarning;

export { diffJson };

type JsonObject = Record<string, unknown>;

export function userVisibleAssistantSnapshot(snapshot: AssistantVersionSnapshot): JsonObject {
  const { schemaVersion: _schemaVersion, ...rest } = snapshot;
  return { ...rest };
}

/**
 * `schemaVersion` is storage metadata, not Assistant configuration, so it is never shown as a
 * user change. V1 snapshots predate reusable Tool selection history; when either side is V1 we
 * intentionally omit `/reusableTools` instead of lying that tools were attached/detached. The
 * caller gets an explicit warning that this historical dimension cannot be compared.
 */
export function comparableAssistantSnapshots(
  before: AssistantVersionSnapshot,
  after: AssistantVersionSnapshot,
): { before: JsonObject; after: JsonObject; warnings: AssistantVersionDiffWarning[] } {
  const beforeComparable = userVisibleAssistantSnapshot(before);
  const afterComparable = userVisibleAssistantSnapshot(after);
  const warnings: AssistantVersionDiffWarning[] = [];

  if (before.schemaVersion === 1 || after.schemaVersion === 1) {
    delete beforeComparable.reusableTools;
    delete afterComparable.reusableTools;
    warnings.push({
      code: "HISTORICAL_DIMENSION_UNAVAILABLE",
      path: "/reusableTools",
      message: "Reusable Tool selections were not versioned by Assistant snapshot schema v1, so this dimension cannot be compared reliably.",
    });
  }

  return { before: beforeComparable, after: afterComparable, warnings };
}
