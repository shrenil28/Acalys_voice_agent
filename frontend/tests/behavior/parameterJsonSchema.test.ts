import { describe, expect, it } from "vitest";
import {
  MAX_PARAMETER_DEPTH,
  exportParameterJsonSchema,
  importParameterJsonSchema,
} from "@/features/tools/parameter-json-schema";

/*
 * JSON Schema import and export (owner decision, 15 September 2026): a pasted schema becomes builder
 * rows, anything the builder cannot represent is reported by path -- never silently dropped -- and the
 * export is what the server publishes to the model.
 */

describe("importing a JSON Schema onto builder rows", () => {
  it("maps nested objects, array items, requirements, patterns and formats", () => {
    const imported = importParameterJsonSchema(JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["order"],
      properties: {
        order: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "integer", description: "Order number" },
            placed: { type: "string", format: "date-time" },
            lines: { type: "array", items: { type: "object", properties: { sku: { type: "string", pattern: "^[A-Z]{3}$" } } } },
          },
        },
        channel: { type: "string", enum: ["voice", "sms"] },
      },
    }));
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.locked).toBe(true);
    expect(imported.unsupported).toEqual([]);
    const [order, channel] = imported.properties;
    expect(order).toMatchObject({ name: "order", type: "object", required: true });
    expect(order!.properties!.map((row) => [row.name, row.type, row.required])).toEqual([
      ["id", "integer", true], ["placed", "string", false], ["lines", "array", false],
    ]);
    expect(order!.properties![1]!.format).toBe("date-time");
    expect(order!.properties![2]!.items!.properties![0]).toMatchObject({ name: "sku", pattern: "^[A-Z]{3}$" });
    expect(channel).toMatchObject({ enumValues: ["voice", "sms"], required: false });
  });

  it("reports every keyword it cannot represent, by path, instead of dropping it silently", () => {
    const imported = importParameterJsonSchema(JSON.stringify({
      type: "object",
      title: "Order",
      properties: {
        note: { type: ["string", "null"], default: "none", minLength: 2 },
      },
    }));
    expect(imported.ok && imported.unsupported.sort()).toEqual([
      "/properties/note/default", "/properties/note/minLength", "/properties/note/type", "/title",
    ]);
    expect(imported.ok && imported.properties[0]!.type).toBe("string");
  });

  it("refuses what is not a parameters object, or nests too deeply", () => {
    expect(importParameterJsonSchema("not json")).toMatchObject({ ok: false });
    expect(importParameterJsonSchema(JSON.stringify({ type: "array" }))).toMatchObject({ ok: false });
    // Five levels of properties import; a sixth is refused, as the server refuses it at publish.
    const nest = (levels: number) => {
      let node: Record<string, unknown> = { type: "string" };
      for (let level = 1; level < levels; level += 1) node = { type: "object", properties: { child: node } };
      return JSON.stringify({ type: "object", properties: { root: node } });
    };
    expect(importParameterJsonSchema(nest(MAX_PARAMETER_DEPTH))).toMatchObject({ ok: true });
    expect(importParameterJsonSchema(nest(MAX_PARAMETER_DEPTH + 1))).toMatchObject({ ok: false });
  });
});

describe("exporting builder rows", () => {
  it("round-trips an imported schema to what the server publishes", () => {
    const source = {
      type: "object",
      properties: {
        order: { type: "object", properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false },
      },
      required: ["order"],
      additionalProperties: false,
    };
    const imported = importParameterJsonSchema(JSON.stringify(source));
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(JSON.parse(exportParameterJsonSchema(imported.properties, true))).toEqual(source);
  });
});
