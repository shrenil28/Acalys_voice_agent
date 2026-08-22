import { describe, expect, it } from "vitest";
import { defaultToolDocument } from "../../src/modules/tools/tool.defaults.js";
import { ToolVersionSnapshotSchema } from "../../src/modules/tools/tool-version.schemas.js";

function withoutEditorIds(value: any): any {
  if (Array.isArray(value)) return value.map(withoutEditorIds);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "id").map(([key, child]) => [key, withoutEditorIds(child)]));
}

function snapshot() {
  const document = withoutEditorIds(defaultToolDocument());
  return {
    schemaVersion: 1 as const,
    name: "Tool",
    apiType: "function" as const,
    description: "",
    async: false,
    strict: false,
    credentialId: null,
    document: { ...document, fn: { ...document.fn, credential: "none", headers: [] } },
    headers: [],
  };
}

describe("ToolVersionSnapshotSchema", () => {
  it("accepts a secret-free, id-free historical document", () => {
    const value = snapshot();
    expect(ToolVersionSnapshotSchema.parse(value)).toEqual(value);
  });

  it("rejects editor-owned nested ids anywhere in the historical document", () => {
    const value = snapshot();
    value.document.messages[0]!.id = "tlp_should-not-be-versioned";
    expect(() => ToolVersionSnapshotSchema.parse(value)).toThrow(/must not contain editor-owned nested ids/i);
  });

  it("rejects credential placement or header plaintext inside snapshot JSON", () => {
    const credential = snapshot();
    credential.document.fn.credential = "cred_secret_reference";
    expect(() => ToolVersionSnapshotSchema.parse(credential)).toThrow(/stored outside/i);

    const header = snapshot();
    header.document.fn.headers = [{ name: "Authorization", value: "Bearer secret" }];
    expect(() => ToolVersionSnapshotSchema.parse(header)).toThrow(/encrypted version-header rows/i);
  });
});
