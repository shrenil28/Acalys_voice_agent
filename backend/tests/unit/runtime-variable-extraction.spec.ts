import { describe, expect, it } from "vitest";
import type { RuntimeConversationMessage } from "../../src/modules/runtime/runtime-adapters.js";
import {
  mergeExtracted, readExtractionPlan, transcriptSnapshot, validateExtraction,
  type ExtractionField,
} from "../../src/modules/runtime/runtime-variable-extraction.js";

/**
 * What a provider returns decides what a later Assistant tells a caller, so the interesting
 * cases are the ones where accepting bad output would be worse than extracting nothing.
 */

const fields = (overrides: Partial<ExtractionField>[] = []): ExtractionField[] =>
  overrides.map((field) => ({
    name: "preferredDate", type: "string", description: "", required: false, ...field,
  })) as ExtractionField[];

describe("readExtractionPlan", () => {
  it("reads the stored fields", () => {
    const plan = readExtractionPlan({
      fields: [{ name: "preferredDate", type: "string", description: "when", required: true }],
    });
    expect(plan).toEqual([
      { name: "preferredDate", type: "string", description: "when", required: true },
    ]);
  });

  /**
   * An empty plan must not reach a provider. Paying for a model call to extract zero fields is
   * pure cost, and a failure from it would be a failure nobody asked for.
   */
  it("treats an empty or absent plan as nothing to do", () => {
    expect(readExtractionPlan({})).toBeNull();
    expect(readExtractionPlan({ fields: [] })).toBeNull();
    expect(readExtractionPlan(undefined)).toBeNull();
  });

  it("treats a corrupt stored plan as nothing to do rather than an error", () => {
    // Corrupt history is not a reason to fail a caller's transfer.
    expect(readExtractionPlan({ fields: "not an array" })).toBeNull();
    expect(readExtractionPlan({ fields: [{ name: "1bad" }] })).toBeNull();
  });
});

describe("validateExtraction", () => {
  /**
   * A whole-result null, array or primitive is not an extraction. This is the case where a
   * provider "succeeded" and returned something unusable.
   */
  it("refuses a result that is not an object", () => {
    for (const raw of [null, [], "text", 42, true]) {
      expect(validateExtraction(fields([{}]), raw)).toEqual({ valid: false, reason: "non_object_output" });
    }
  });

  it("keeps values that match their declared type", () => {
    const plan = fields([
      { name: "preferredDate", type: "string" },
      { name: "partySize", type: "number" },
      { name: "confirmed", type: "boolean" },
    ]);
    expect(validateExtraction(plan, { preferredDate: "2026-09-01", partySize: 4, confirmed: true }))
      .toEqual({ valid: true, values: { preferredDate: "2026-09-01", partySize: 4, confirmed: true } });
  });

  it("refuses a value whose type is not what was asked for", () => {
    // The next Assistant was told to expect a number and would reason about a string.
    expect(validateExtraction(fields([{ name: "partySize", type: "number" }]), { partySize: "four" }))
      .toMatchObject({ valid: false, reason: "schema_validation_failed" });
    expect(validateExtraction(fields([{ name: "partySize", type: "number" }]), { partySize: Number.NaN }))
      .toMatchObject({ valid: false, reason: "schema_validation_failed" });
  });

  it("honours a declared enum as the whole set of acceptable answers", () => {
    const plan = fields([{ name: "tier", type: "string", enumValues: ["gold", "silver"] }]);
    expect(validateExtraction(plan, { tier: "gold" })).toMatchObject({ valid: true });
    expect(validateExtraction(plan, { tier: "bronze" })).toMatchObject({ valid: false });
  });

  it("allows an optional field to be absent or null, and refuses a required one to be", () => {
    const optional = fields([{ name: "middleName", required: false }]);
    expect(validateExtraction(optional, {})).toEqual({ valid: true, values: {} });
    expect(validateExtraction(optional, { middleName: null })).toEqual({ valid: true, values: {} });

    const required = fields([{ name: "preferredDate", required: true }]);
    expect(validateExtraction(required, {})).toMatchObject({ valid: false });
    // A property-level null is different from a null whole result, and both are refused here
    // only because the author said the value has to be present.
    expect(validateExtraction(required, { preferredDate: null })).toMatchObject({ valid: false });
  });

  /**
   * All or nothing. A half-merged result leaves the call holding some of what was asked for
   * and some not, with nothing recording which.
   */
  it("rejects the whole result when any field fails, not just that field", () => {
    const plan = fields([
      { name: "preferredDate", type: "string" },
      { name: "partySize", type: "number" },
    ]);
    expect(validateExtraction(plan, { preferredDate: "2026-09-01", partySize: "four" }))
      .toMatchObject({ valid: false });
  });

  it("ignores properties nobody asked for", () => {
    const plan = fields([{ name: "preferredDate" }]);
    expect(validateExtraction(plan, { preferredDate: "x", smuggled: "y" }))
      .toEqual({ valid: true, values: { preferredDate: "x" } });
  });

  it("refuses an oversized string rather than carrying it for the rest of the call", () => {
    expect(validateExtraction(fields([{ name: "notes" }]), { notes: "x".repeat(50_000) }))
      .toMatchObject({ valid: false });
  });
});

describe("mergeExtracted", () => {
  /** A caller who corrects themselves should be believed the second time. */
  it("replaces an existing value of the same name", () => {
    expect(mergeExtracted({ preferredTime: "13:00" }, { preferredTime: "14:00" }))
      .toEqual({ preferredTime: "14:00" });
  });

  it("keeps values the extraction did not mention", () => {
    expect(mergeExtracted({ patientId: "p_42" }, { intent: "scheduling" }))
      .toEqual({ patientId: "p_42", intent: "scheduling" });
  });

  it("returns a new bag rather than mutating the old one", () => {
    // A rejected result must not be able to leave a partial write behind.
    const before = { a: 1 };
    const after = mergeExtracted(before, { b: 2 });
    expect(before).toEqual({ a: 1 });
    expect(after).toEqual({ a: 1, b: 2 });
  });

  it("drops prototype keys", () => {
    const merged = mergeExtracted({}, JSON.parse('{"__proto__":{"polluted":1},"ok":"yes"}'));
    expect(merged).toEqual({ ok: "yes" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("transcriptSnapshot", () => {
  const message = (content: string): RuntimeConversationMessage => ({ role: "user", content });

  it("copies rather than sharing, so later turns cannot race into a request", () => {
    const history = [message("one")];
    const snapshot = transcriptSnapshot(history);
    history.push(message("two"));
    expect(snapshot).toHaveLength(1);
  });

  it("bounds a long call", () => {
    const snapshot = transcriptSnapshot(Array.from({ length: 1_000 }, (_, i) => message(`m${i}`)));
    expect(snapshot.length).toBeLessThanOrEqual(400);
    // Keeps the most recent, which is what a routing decision is actually about.
    expect(snapshot.at(-1)!.content).toBe("m999");
  });

  it("bounds one enormous message", () => {
    expect(transcriptSnapshot([message("x".repeat(50_000))])[0]!.content.length).toBeLessThanOrEqual(8_000);
  });
});
