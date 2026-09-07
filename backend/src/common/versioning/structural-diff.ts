/**
 * Deterministic structural diff over canonical resource configuration.
 *
 * Shared by every versioned resource rather than reimplemented per module. Two implementations
 * is how one surface starts calling a reordered array a change while another calls it equal,
 * and the Dashboard renders both from the same component.
 *
 * Diffing is always performed over the CANONICAL logical configuration a caller can actually
 * edit -- never raw database rows -- so storage metadata, editor-owned nested ids and encrypted
 * secret envelopes never appear as user-visible changes. Callers are responsible for reducing
 * their snapshot to that comparable form before calling in.
 */

export type StructuralChangeKind = "added" | "removed" | "changed";

export type StructuralChange = {
  /** RFC 6901 JSON Pointer into the user-visible configuration. */
  path: string;
  kind: StructuralChangeKind;
  before?: unknown;
  after?: unknown;
};

export type StructuralDiffWarning = {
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
export function diffJson(before: unknown, after: unknown, path = ""): StructuralChange[] {
  if (sameScalar(before, after)) return [];

  if (Array.isArray(before) && Array.isArray(after)) {
    const changes: StructuralChange[] = [];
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
    const changes: StructuralChange[] = [];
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
