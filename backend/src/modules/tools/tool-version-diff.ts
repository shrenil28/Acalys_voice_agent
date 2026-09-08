import { diffJson } from "../../common/versioning/structural-diff.js";
import type { StructuralChange } from "../../common/versioning/structural-diff.js";
import { storedConfiguration } from "./tool.service.js";
import type { ToolDocument } from "./tool.schemas.js";

/**
 * Diffing for reusable Tool configuration.
 *
 * Diffs the canonical logical Tool configuration, never raw database rows: storage metadata
 * (revisions, timestamps, snapshot hashes, row ids) and editor-owned nested ids are excluded, so
 * saving a Tool without changing it produces no changes and reordering the editor's internal ids
 * never reads as a user edit.
 *
 * HTTP header VALUES are operational secrets and never appear here in any form -- not as
 * plaintext, and not as a digest, since a digest of a low-entropy header value is guessable
 * offline. They are reported the same way the Assistant publish review reports its signing
 * secret: an explicit change entry carrying only redacted markers. That keeps "this header's
 * value was rotated" visible, which a name-only comparison would silently lose, without the
 * diff, history, export or audit trail ever carrying the value itself.
 */

/** Marker for a secret that exists on the BEFORE side. Never a real or derived value. */
export const REDACTED_SECRET = "[redacted]";
/** Marker for a secret being introduced or replaced on the AFTER side. */
export const REPLACEMENT_SECRET = "[replacement secret]";

export type ToolComparableInput = {
  name: string;
  apiType: string;
  description: string;
  async: boolean;
  strict: boolean;
  credentialId: string | null;
  document: ToolDocument;
};

type JsonObject = Record<string, unknown>;

function stripEditorIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripEditorIds);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "id")
      .map(([key, child]) => [key, stripEditorIds(child)]),
  );
}

/**
 * The user-visible, secret-free comparable form of one Tool configuration.
 *
 * `credentialId` is a tenant-owned reference rather than secret material, so it is shown: which
 * credential a Tool authenticates with is exactly the kind of change a reviewer must see. The
 * credential's contents are never resolved here.
 */
export function comparableToolConfiguration(input: ToolComparableInput): JsonObject {
  return {
    name: input.name,
    apiType: input.apiType,
    description: input.description,
    async: input.async,
    strict: input.strict,
    credentialId: input.credentialId,
    document: stripEditorIds(storedConfiguration(input.document)),
    // Names only. Values are compared separately and reported redacted.
    headers: input.document.fn.headers.map((header) => ({ name: header.name })),
  };
}

/**
 * Header value changes, reported without disclosing any value.
 *
 * Only positions present on both sides under the SAME name are inspected. A header that was
 * added, removed or renamed is already a structural change on the redacted comparable, and
 * emitting a value change for it too would double-report one edit.
 */
function headerValueChanges(before: ToolComparableInput, after: ToolComparableInput): StructuralChange[] {
  const beforeHeaders = before.document.fn.headers;
  const afterHeaders = after.document.fn.headers;
  const changes: StructuralChange[] = [];
  const shared = Math.min(beforeHeaders.length, afterHeaders.length);
  for (let index = 0; index < shared; index += 1) {
    const from = beforeHeaders[index]!;
    const to = afterHeaders[index]!;
    if (from.name !== to.name) continue;
    if (from.value === to.value) continue;
    changes.push({
      path: `/headers/${index}/value`,
      kind: "changed",
      before: REDACTED_SECRET,
      after: REPLACEMENT_SECRET,
    });
  }
  return changes;
}

/**
 * Deterministic structural diff between two Tool configurations.
 *
 * Ordering is stable: structural changes first in canonical pointer order, then header-value
 * changes in header order, so two identical inputs always produce byte-identical output and the
 * Dashboard can render it without sorting.
 */
export function diffToolConfigurations(
  before: ToolComparableInput,
  after: ToolComparableInput,
): StructuralChange[] {
  return [
    ...diffJson(comparableToolConfiguration(before), comparableToolConfiguration(after)),
    ...headerValueChanges(before, after),
  ];
}
