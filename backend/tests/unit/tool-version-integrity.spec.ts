import { describe, expect, it } from "vitest";
import { defaultToolDocument } from "../../src/modules/tools/tool.defaults.js";
import {
  toolVersionEnvelopeHash,
  toolVersionHeaderAad,
  toolVersionSnapshotHash,
  verifyToolVersionSnapshot,
} from "../../src/modules/tools/tool-version-integrity.js";

/**
 * Integrity for immutable published Tool versions.
 *
 * These checks are shared by the version service and the runtime deliberately: a published
 * version is what a live call executes, so "is this the thing that was published" must be
 * answered the same way on both paths.
 */

/**
 * A version document, not an editor document.
 *
 * Published snapshots deliberately carry no editor-owned nested ids, no inline credential
 * reference and no header values -- those live in encrypted rows. Building the fixture this
 * way keeps the test honest about what actually gets stored.
 */
function versionDocument() {
  const document = defaultToolDocument() as Record<string, unknown>;
  const stripIds = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripIds);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "id")
        .map(([key, child]) => [key, stripIds(child)]),
    );
  };
  const stripped = stripIds(document) as Record<string, unknown>;
  stripped.fn = { ...(stripped.fn as Record<string, unknown>), credential: "none", headers: [] };
  return stripped;
}

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    name: "lookup_customer",
    apiType: "function",
    description: "Look up a customer.",
    async: false,
    strict: false,
    credentialId: null,
    document: versionDocument(),
    headers: [],
    ...overrides,
  };
}

function row(overrides: Record<string, unknown> = {}) {
  const value = snapshot();
  return { id: "toolv_1", snapshot: value, snapshotHash: toolVersionSnapshotHash(value as never), ...overrides };
}

describe("verifyToolVersionSnapshot", () => {
  it("accepts a row that agrees with its own hash", () => {
    expect(verifyToolVersionSnapshot(row())).toMatchObject({ name: "lookup_customer", apiType: "function" });
  });

  it("refuses a snapshot whose stored content was altered", () => {
    // The hash still describes the ORIGINAL content, so the row now disagrees with itself.
    const tampered = row({ snapshot: snapshot({ name: "exfiltrate" }) });
    expect(() => verifyToolVersionSnapshot(tampered)).toThrow(/integrity/i);
  });

  it("refuses a snapshot that is not a valid version document at all", () => {
    expect(() => verifyToolVersionSnapshot({ id: "toolv_1", snapshot: { nope: true }, snapshotHash: "x" }))
      .toThrow(/invalid/i);
  });

  it("reports tampering as a server fault rather than a client error", () => {
    // A row written by this system disagreeing with itself is not something a caller did.
    try {
      verifyToolVersionSnapshot(row({ snapshotHash: "f".repeat(64) }));
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as { statusCode: number }).statusCode).toBe(500);
      expect((error as { code: string }).code).toBe("TOOL_VERSION_INTEGRITY_FAILED");
    }
  });

  it("still verifies a version published before Function Tools had a protocol, without adding one", () => {
    // The hash covers the PARSED snapshot, so a new field with a default would change the hash of
    // every version stored before it and fail them all. The protocol fields are optional, no default.
    const legacy = row();
    expect((legacy.snapshot.document.fn as Record<string, unknown>).protocol).toBeUndefined();
    const verified = verifyToolVersionSnapshot(legacy) as unknown as { document: { fn: Record<string, unknown> } };
    expect(verified.document.fn).not.toHaveProperty("protocol");
    expect(verified.document.fn).not.toHaveProperty("sharedContext");

    const document = versionDocument();
    const withProtocol = snapshot({
      document: {
        ...document,
        fn: {
          ...(document.fn as Record<string, unknown>),
          protocol: "compatible-tool-call-envelope",
          sharedContext: { customer: true, phoneNumber: false, conversation: false, variables: false },
        },
      },
    });
    const hash = toolVersionSnapshotHash(withProtocol as never);
    expect(hash).not.toBe(legacy.snapshotHash);
    expect(verifyToolVersionSnapshot({ id: "toolv_2", snapshot: withProtocol, snapshotHash: hash })).toBeTruthy();
  });

  it("hashes by content, not by key order", () => {
    // Canonical hashing matters: a re-serialised row must not read as tampered.
    const original = snapshot();
    const a = toolVersionSnapshotHash(original as never);
    // Same content, keys enumerated in a different order.
    const reordered = Object.fromEntries(Object.entries(original).reverse());
    expect(toolVersionSnapshotHash(reordered as never)).toBe(a);
  });
});

describe("tool version header binding", () => {
  it("changes the envelope hash when any part of the envelope changes", () => {
    const base = { ciphertext: "c", iv: "i", tag: "t", keyVersion: 1 };
    const hash = toolVersionEnvelopeHash(base);
    // Each of these is a different stored secret, and must not pass as the published one.
    expect(toolVersionEnvelopeHash({ ...base, ciphertext: "c2" })).not.toBe(hash);
    expect(toolVersionEnvelopeHash({ ...base, iv: "i2" })).not.toBe(hash);
    expect(toolVersionEnvelopeHash({ ...base, tag: "t2" })).not.toBe(hash);
    expect(toolVersionEnvelopeHash({ ...base, keyVersion: 2 })).not.toBe(hash);
    expect(toolVersionEnvelopeHash({ ...base })).toBe(hash);
  });

  it("binds a header secret to its organization, tool, version and header", () => {
    // AAD is what stops a ciphertext being lifted from one row and decrypted in another.
    const aad = toolVersionHeaderAad("org_1", "tool_1", "toolv_1", "tvh_1");
    expect(toolVersionHeaderAad("org_2", "tool_1", "toolv_1", "tvh_1")).not.toBe(aad);
    expect(toolVersionHeaderAad("org_1", "tool_2", "toolv_1", "tvh_1")).not.toBe(aad);
    expect(toolVersionHeaderAad("org_1", "tool_1", "toolv_2", "tvh_1")).not.toBe(aad);
    expect(toolVersionHeaderAad("org_1", "tool_1", "toolv_1", "tvh_2")).not.toBe(aad);
  });
});
