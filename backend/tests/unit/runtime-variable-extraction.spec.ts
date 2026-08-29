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

/**
 * Composite extraction.
 *
 * A caller who reads out an address or lists three order numbers produces one value with
 * structure. The cases that matter are the ones where accepting the wrong shape would put a
 * value into a later member's prompt that renders as something the author never described.
 */
describe("composite extraction fields", () => {
  const field = (over: Partial<ExtractionField>): ExtractionField => ({
    name: "value", type: "string", description: "", required: false, ...over,
  }) as ExtractionField;

  it("reads a nested plan and keeps children only where the type can hold them", () => {
    const plan = readExtractionPlan({
      fields: [
        {
          name: "address",
          type: "object",
          fields: [{ name: "postcode", type: "string", required: true }],
        },
        { name: "orders", type: "array", items: [{ name: "", type: "integer" }] },
      ],
    });

    expect(plan?.[0]?.fields?.[0]).toMatchObject({ name: "postcode", required: true });
    expect(plan?.[0]?.items).toBeUndefined();
    expect(plan?.[1]?.items?.[0]).toMatchObject({ type: "integer" });
    expect(plan?.[1]?.fields).toBeUndefined();
  });

  it("refuses a plan nested deeper than the runtime will walk on a live turn", () => {
    // Six levels: one past the bound. A deep tree is walked per handoff, so the limit is what
    // stops a stored plan from making a live turn expensive.
    const wrap = (levels: number) => {
      let nested: Record<string, unknown> = { name: "leaf", type: "string" };
      for (let depth = 1; depth < levels; depth += 1) {
        nested = { name: `level${depth}`, type: "object", fields: [nested] };
      }
      return { fields: [nested] };
    };

    // Asserted on both sides of the bound: a test that only proves rejection would still pass
    // if nesting had been refused outright.
    expect(readExtractionPlan(wrap(5))).not.toBeNull();
    expect(readExtractionPlan(wrap(6))).toBeNull();
  });

  it("separates integer from number rather than treating both as numeric", () => {
    const integer = [field({ name: "count", type: "integer" })];
    expect(validateExtraction(integer, { count: 3 })).toEqual({ valid: true, values: { count: 3 } });
    // 3.5 is a perfectly good number and a wrong answer to "how many".
    expect(validateExtraction(integer, { count: 3.5 })).toMatchObject({ valid: false });
    expect(validateExtraction(integer, { count: Number.NaN })).toMatchObject({ valid: false });
  });

  it("validates an object's declared properties and leaves undeclared ones alone", () => {
    const declared = [
      field({
        name: "address",
        type: "object",
        fields: [
          field({ name: "postcode", type: "string", required: true }),
          field({ name: "floor", type: "integer" }),
        ],
      }),
    ];

    expect(validateExtraction(declared, { address: { postcode: "SW1", extra: "ignored" } }))
      .toMatchObject({ valid: true });
    // A required property that never arrived is the case the author asked to be told about.
    expect(validateExtraction(declared, { address: { floor: 2 } })).toMatchObject({ valid: false });
    expect(validateExtraction(declared, { address: { postcode: "SW1", floor: 1.5 } }))
      .toMatchObject({ valid: false });
    expect(validateExtraction(declared, { address: ["SW1"] })).toMatchObject({ valid: false });
  });

  it("treats array item shapes as alternatives, not positions", () => {
    const either = [
      field({
        name: "refs",
        type: "array",
        items: [field({ type: "integer" }), field({ type: "string" })],
      }),
    ];
    expect(validateExtraction(either, { refs: [1, "two", 3] })).toMatchObject({ valid: true });
    expect(validateExtraction(either, { refs: [1, true] })).toMatchObject({ valid: false });
    // A null element is not an absent key: there is no name for it to be missing under.
    expect(validateExtraction(either, { refs: [null] })).toMatchObject({ valid: false });
  });

  it("refuses a polluting key nested inside an extracted object", () => {
    // This value is merged into the call's variable bag as part of its parent, so the guard
    // has to hold at every level rather than only at the top.
    const nested = [
      field({ name: "meta", type: "object", fields: [field({ name: "__proto__" })] }),
    ];
    expect(validateExtraction(nested, { meta: { ["__proto__"]: "x" } })).toMatchObject({ valid: false });
  });
});
