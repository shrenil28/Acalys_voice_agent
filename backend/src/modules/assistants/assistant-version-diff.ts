import type { AssistantVersionSnapshot } from "./assistant-version.schemas.js";

export type AssistantVersionChangeKind = "added" | "removed" | "changed";

export type AssistantVersionChange = {
  /** RFC 6901 JSON Pointer into the user-visible Assistant version configuration. */
  path: string;
  kind: AssistantVersionChangeKind;
  before?: unknown;
  after?: unknown;
};

export type AssistantVersionDiffWarning = {
  code: "HISTORICAL_DIMENSION_UNAVAILABLE";
  path: string;
  message: string;
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pointerToken(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function childPath(parent: string, key: string | number): string {
  return `${parent}/${pointerToken(String(key))}`;
}

function sameScalar(a: unknown, b: unknown): boolean {
  return Object.is(a, b);
}

/**
 * Produces a deterministic structural diff rather than a textual diff. This keeps the API stable
 * for the Dashboard while allowing the UI to render unified, side-by-side, or field-based views.
 * Object keys are traversed lexicographically and array positions in ascending order.
 */
export function diffJson(before: unknown, after: unknown, path = ""): AssistantVersionChange[] {
  if (sameScalar(before, after)) return [];

  if (Array.isArray(before) && Array.isArray(after)) {
    const changes: AssistantVersionChange[] = [];
    const length = Math.max(before.length, after.length);
    for (let index = 0; index < length; index += 1) {
      const hasBefore = index < before.length;
      const hasAfter = index < after.length;
      const nextPath = childPath(path, index);
      if (!hasBefore) {
        changes.push({ path: nextPath, kind: "added", after: after[index] });
      } else if (!hasAfter) {
        changes.push({ path: nextPath, kind: "removed", before: before[index] });
      } else {
        changes.push(...diffJson(before[index], after[index], nextPath));
      }
    }
    return changes;
  }

  if (isObject(before) && isObject(after)) {
    const changes: AssistantVersionChange[] = [];
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
      const nextPath = childPath(path, key);
      if (!hasBefore) {
        changes.push({ path: nextPath, kind: "added", after: after[key] });
      } else if (!hasAfter) {
        changes.push({ path: nextPath, kind: "removed", before: before[key] });
      } else {
        changes.push(...diffJson(before[key], after[key], nextPath));
      }
    }
    return changes;
  }

  return [{ path: path || "/", kind: "changed", before, after }];
}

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
