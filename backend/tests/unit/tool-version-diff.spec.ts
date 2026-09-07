import { describe, expect, it } from "vitest";
import { defaultToolDocument } from "../../src/modules/tools/tool.defaults.js";
import {
  comparableToolConfiguration,
  diffToolConfigurations,
  type ToolComparableInput,
} from "../../src/modules/tools/tool-version-diff.js";

function configuration(overrides: Partial<ToolComparableInput> = {}): ToolComparableInput {
  const document = defaultToolDocument();
  return {
    name: "lookup_order",
    apiType: "function",
    description: "",
    async: false,
    strict: false,
    credentialId: null,
    document,
    ...overrides,
  };
}

function withHeaders(headers: { name: string; value: string }[]): ToolComparableInput {
  const base = configuration();
  return { ...base, document: { ...base.document, fn: { ...base.document.fn, headers } } };
}

describe("Tool configuration diff", () => {
  it("reports nothing for two identical configurations", () => {
    expect(diffToolConfigurations(configuration(), configuration())).toEqual([]);
  });

  it("never carries a header value into the comparable form", () => {
    const comparable = comparableToolConfiguration(withHeaders([{ name: "Authorization", value: "Bearer super-secret" }]));
    expect(JSON.stringify(comparable)).not.toContain("super-secret");
    expect(comparable.headers).toEqual([{ name: "Authorization" }]);
  });

  it("reports a value-only rotation as a change without disclosing either value", () => {
    const changes = diffToolConfigurations(
      withHeaders([{ name: "X-Api-Key", value: "old-secret" }]),
      withHeaders([{ name: "X-Api-Key", value: "new-secret" }]),
    );
    expect(changes).toEqual([
      { path: "/headers/0/value", kind: "changed", before: "[redacted]", after: "[replacement secret]" },
    ]);
    const serialized = JSON.stringify(changes);
    expect(serialized).not.toContain("old-secret");
    expect(serialized).not.toContain("new-secret");
  });

  it("reports an added header once, by name, and not also as a value change", () => {
    const changes = diffToolConfigurations(withHeaders([]), withHeaders([{ name: "X-Trace", value: "added-secret" }]));
    expect(changes).toEqual([
      { path: "/headers/0", kind: "added", after: { name: "X-Trace" } },
    ]);
    expect(JSON.stringify(changes)).not.toContain("added-secret");
  });

  it("reports a removed header once, by name", () => {
    const changes = diffToolConfigurations(withHeaders([{ name: "X-Trace", value: "removed-secret" }]), withHeaders([]));
    expect(changes).toEqual([
      { path: "/headers/0", kind: "removed", before: { name: "X-Trace" } },
    ]);
    expect(JSON.stringify(changes)).not.toContain("removed-secret");
  });

  it("treats a rename at the same position as a name change, not a secret rotation", () => {
    // Renaming while keeping the value is one edit. Emitting a value change too would tell a
    // reviewer a secret was rotated when it was not.
    const changes = diffToolConfigurations(
      withHeaders([{ name: "X-Old", value: "same-secret" }]),
      withHeaders([{ name: "X-New", value: "same-secret" }]),
    );
    expect(changes).toEqual([
      { path: "/headers/0/name", kind: "changed", before: "X-Old", after: "X-New" },
    ]);
  });

  it("shows which credential a Tool authenticates with, since that is a reference and not a secret", () => {
    expect(diffToolConfigurations(
      configuration({ credentialId: null }),
      configuration({ credentialId: "cred_abc" }),
    )).toEqual([
      { path: "/credentialId", kind: "changed", before: null, after: "cred_abc" },
    ]);
  });

  it("ignores editor-owned nested ids so reordering internal identity is not a user edit", () => {
    const before = configuration();
    const after = configuration();
    after.document.messages[0]!.id = "tlp_regenerated-by-the-editor";
    expect(diffToolConfigurations(before, after)).toEqual([]);
  });

  it("is deterministic: structural changes in pointer order, then header values", () => {
    const before = withHeaders([{ name: "X-Api-Key", value: "old" }]);
    const after = { ...withHeaders([{ name: "X-Api-Key", value: "new" }]), description: "now documented", name: "renamed_tool" };
    expect(diffToolConfigurations(before, after).map((change) => change.path)).toEqual([
      "/description",
      "/name",
      "/headers/0/value",
    ]);
  });
});
