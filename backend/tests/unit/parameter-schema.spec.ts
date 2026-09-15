import { describe, expect, it } from "vitest";
import {
  MAX_PARAMETER_DEPTH,
  MAX_PATTERN_INPUT_LENGTH,
  isBoundedPattern,
  toParameterJsonSchema,
  valueMatchesParameterSchema,
  type ParameterProperty,
} from "../../src/modules/tools/parameter-schema.js";

/*
 * Function Tool parameter schemas (owner decisions, 15 September 2026): nested builder rows publish a
 * JSON Schema the runtime enforces at every level -- type including integer, required, enum, nested
 * properties, array items, additionalProperties, and a bounded pattern -- while format is guidance only.
 */

const prop = (overrides: Partial<ParameterProperty> & { name: string }): ParameterProperty => ({
  type: "string", description: "", enumValues: [], required: false, ...overrides,
});

describe("building the schema the model sees", () => {
  it("keeps a flat schema exactly as it always was", () => {
    expect(toParameterJsonSchema({ properties: [prop({ name: "email", required: true, description: "Where to send it" })] }, false)).toEqual({
      type: "object",
      properties: { email: { type: "string", description: "Where to send it" } },
      required: ["email"],
      additionalProperties: true,
    });
  });

  it("nests object properties and array items, strict at every level", () => {
    const schema = toParameterJsonSchema({
      properties: [
        prop({
          name: "order", type: "object", required: true,
          properties: [prop({ name: "id", type: "integer", required: true }), prop({ name: "note" })],
        }),
        prop({ name: "lines", type: "array", items: prop({ name: "line", type: "object", properties: [prop({ name: "sku", required: true })] }) }),
      ],
    }, true);
    expect(schema).toEqual({
      type: "object",
      properties: {
        order: {
          type: "object",
          properties: { id: { type: "integer" }, note: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        lines: {
          type: "array",
          items: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"], additionalProperties: false },
        },
      },
      required: ["order"],
      additionalProperties: false,
    });
  });

  it("coerces enum text to the declared type, integers included", () => {
    expect(toParameterJsonSchema({ properties: [prop({ name: "qty", type: "integer", enumValues: ["1", "2"] })] }, false))
      .toMatchObject({ properties: { qty: { type: "integer", enum: [1, 2] } } });
    expect(toParameterJsonSchema({ properties: [prop({ name: "qty", type: "integer", enumValues: ["1.5"] })] }, false)).toBeNull();
  });

  it("advertises format and a bounded pattern on strings only", () => {
    expect(toParameterJsonSchema({ properties: [prop({ name: "code", pattern: "^[A-Z]{3}-[0-9]{4}$", format: "uuid" })] }, false))
      .toMatchObject({ properties: { code: { pattern: "^[A-Z]{3}-[0-9]{4}$", format: "uuid" } } });
    expect(toParameterJsonSchema({ properties: [prop({ name: "n", type: "number", pattern: "^1$" })] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "d", format: "credit-card" })] }, false)).toBeNull();
  });

  it("refuses a schema it cannot describe safely", () => {
    const tooDeep = (depth: number): ParameterProperty =>
      depth === 0 ? prop({ name: "leaf" }) : prop({ name: `level${depth}`, type: "object", properties: [tooDeep(depth - 1)] });
    // tooDeep(n) is n + 1 levels: five levels publish, a sixth does not.
    expect(toParameterJsonSchema({ properties: [tooDeep(MAX_PARAMETER_DEPTH - 1)] }, false)).not.toBeNull();
    expect(toParameterJsonSchema({ properties: [tooDeep(MAX_PARAMETER_DEPTH)] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "a" }), prop({ name: "a" })] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "a.b" })] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "s", properties: [prop({ name: "x" })] })] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "s", items: prop({ name: "x" }) })] }, false)).toBeNull();
    expect(toParameterJsonSchema({ properties: [prop({ name: "p", pattern: "^(a+)+$" })] }, false)).toBeNull();
  });
});

describe("bounded patterns", () => {
  it("accepts ordinary anchored patterns", () => {
    for (const pattern of ["^[A-Z]{3}$", "^\\d{4}-\\d{2}-\\d{2}$", "^(?:mr|ms|dr)$", "^[a-z0-9._%+-]+@[a-z0-9.-]+$"]) {
      expect(isBoundedPattern(pattern), pattern).toBe(true);
    }
  });

  it("refuses constructs that can backtrack catastrophically, and invalid patterns", () => {
    for (const pattern of ["^(a+)+$", "^(a*)*b$", "^(a|aa)+$", "(x+){2,}", "^(\\w)\\1$", "(?<=a)b", "[", "x".repeat(300)]) {
      expect(isBoundedPattern(pattern), pattern).toBe(false);
    }
  });
});

describe("checking the model's arguments", () => {
  const schema = toParameterJsonSchema({
    properties: [
      prop({ name: "order", type: "object", required: true, properties: [prop({ name: "id", type: "integer", required: true })] }),
      prop({ name: "lines", type: "array", items: prop({ name: "line", type: "object", properties: [prop({ name: "sku", required: true, pattern: "^[A-Z]{3}$" })] }) }),
      prop({ name: "when", format: "date-time" }),
    ],
  }, true)!;

  it("accepts arguments that satisfy every level", () => {
    expect(valueMatchesParameterSchema({ order: { id: 7 }, lines: [{ sku: "ABC" }], when: "not a date" }, schema)).toBe(true);
  });

  it("refuses a wrong type, a missing requirement or an undeclared key at any depth", () => {
    expect(valueMatchesParameterSchema({ order: { id: 7.5 } }, schema)).toBe(false);
    expect(valueMatchesParameterSchema({ order: {} }, schema)).toBe(false);
    expect(valueMatchesParameterSchema({ order: { id: 7, extra: true } }, schema)).toBe(false);
    expect(valueMatchesParameterSchema({ order: { id: 7 }, lines: [{ sku: "ABC" }, { sku: 42 }] }, schema)).toBe(false);
    expect(valueMatchesParameterSchema({}, schema)).toBe(false);
  });

  it("enforces a bounded pattern, and never runs one against an oversized string", () => {
    expect(valueMatchesParameterSchema({ order: { id: 1 }, lines: [{ sku: "abc" }] }, schema)).toBe(false);
    expect(valueMatchesParameterSchema({ order: { id: 1 }, lines: [{ sku: "A".repeat(MAX_PATTERN_INPUT_LENGTH + 1) }] }, schema)).toBe(false);
  });

  it("never enforces format", () => {
    // `when` is declared date-time; a non-date string still passes, as the owner decided.
    expect(valueMatchesParameterSchema({ order: { id: 1 }, when: "tomorrow-ish" }, schema)).toBe(true);
  });
});
