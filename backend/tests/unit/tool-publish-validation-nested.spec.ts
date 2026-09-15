import { describe, expect, it } from "vitest";
import { defaultToolDocument } from "../../src/modules/tools/tool.defaults.js";
import { publishValidation, stabilizeDocumentIds } from "../../src/modules/tools/tool.service.js";

/*
 * Nested parameters and alias expressions at publish (owner decisions, 15 September 2026): a schema
 * the runtime cannot enforce is refused before any Call can use it, SIP headers stay flat, and an
 * expression alias may name only this response's extracted variables.
 */

const prop = (name: string, overrides: Record<string, unknown> = {}) => ({
  id: `p_${name}`, name, type: "string", defaultValue: "", description: "", enumValues: [], required: false, ...overrides,
});

function entity(overrides: { apiType?: string; properties?: unknown[]; headers?: unknown[]; fn?: Record<string, unknown> } = {}) {
  return {
    name: "place_order",
    apiType: overrides.apiType ?? "function",
    async: false,
    strict: false,
    parameters: { locked: false, properties: overrides.properties ?? [] },
    sip: { headers: { properties: overrides.headers ?? [] } },
    query: { knowledgeBases: [] },
    fn: {
      serverUrl: "https://tools.example.com/webhook", requestUrl: "https://tools.example.com/api", headers: [], timeoutSec: 20,
      responseVariables: [], aliases: [], ...overrides.fn,
    },
  };
}

describe("publishing nested parameters", () => {
  it("accepts objects, array items, integer enums, bounded patterns and formats", () => {
    const properties = [
      prop("order", {
        type: "object",
        properties: [
          prop("id", { type: "integer", enumValues: ["1", "2"] }),
          prop("placed", { format: "date-time" }),
          prop("lines", { type: "array", items: prop("line", { type: "object", properties: [prop("sku", { pattern: "^[A-Z]{3}-\\d{4}$" })] }) }),
        ],
      }),
    ];
    expect(publishValidation(entity({ properties }))).toEqual({});
    expect(publishValidation(entity({ apiType: "apiRequest", properties }))).toEqual({});
  });

  it("refuses a pattern the runtime cannot evaluate in bounded time", () => {
    for (const pattern of ["(a+)+$", "(a|aa)*$", "(\\w)\\1", "(?<=x)y", "["]) {
      const issues = publishValidation(entity({ properties: [prop("code", { pattern })] }));
      expect(issues.parameters, pattern).toBeDefined();
    }
  });

  it("publishes five levels of properties and refuses a sixth", () => {
    const nest = (levels: number) => {
      let node = prop("leaf");
      for (let level = 1; level < levels; level += 1) node = prop(`level${level}`, { type: "object", properties: [node] });
      return node;
    };
    expect(publishValidation(entity({ properties: [nest(5)] })).parameters).toBeUndefined();
    expect(publishValidation(entity({ properties: [nest(6)] })).parameters).toBeDefined();
    // An array's item definition is a level too.
    expect(publishValidation(entity({ properties: [prop("list", { type: "array", items: nest(5) })] })).parameters).toBeDefined();
  });

  it("refuses an integer enum value that is not an integer", () => {
    expect(publishValidation(entity({ properties: [prop("count", { type: "integer", enumValues: ["1.5"] })] })).parameters).toBeDefined();
  });

  it("keeps SIP headers flat", () => {
    const headers = [prop("X-Order", { type: "object", properties: [prop("id")] })];
    expect(publishValidation(entity({ apiType: "sipRequest", headers }))["sip.headers"]).toBeDefined();
  });
});

describe("publishing alias expressions", () => {
  const responseVariables = [
    { id: "v1", name: "first", type: "String", required: true },
    { id: "v2", name: "last", type: "String", required: true },
  ];

  it("accepts an expression over this response's variables", () => {
    const aliases = [{ id: "a1", from: "", to: "fullName", expression: "{{ first }} {{ last | upcase }}" }];
    expect(publishValidation(entity({ fn: { responseVariables, aliases } }))).toEqual({});
  });

  it("refuses an expression naming anything else, or an invalid one", () => {
    const unknown = [{ id: "a1", from: "", to: "fullName", expression: "{{ first }} {{ customer.name }}" }];
    expect(publishValidation(entity({ fn: { responseVariables, aliases: unknown } }))["fn.aliases.0.expression"]).toBeDefined();
    const invalid = [{ id: "a1", from: "", to: "fullName", expression: "{{ first " }];
    expect(publishValidation(entity({ fn: { responseVariables, aliases: invalid } }))["fn.aliases.0.expression"]).toBeDefined();
  });
});

describe("server-owned ids on nested parameter rows", () => {
  const withParameters = (properties: unknown[]) => {
    const document = defaultToolDocument();
    document.parameters.properties = properties as typeof document.parameters.properties;
    return document;
  };

  it("replaces client ids at every level, and keeps ids the Tool already had", () => {
    const first = stabilizeDocumentIds(withParameters([
      prop("order", { id: "client_order", type: "object", properties: [prop("id", { id: "client_id" })] }),
      prop("tags", { id: "client_tags", type: "array", items: prop("tag", { id: "client_tag" }) }),
    ]));
    const [order, tags] = first.parameters.properties;
    const ids = [order!.id, order!.properties![0]!.id, tags!.id, tags!.items!.id];
    for (const id of ids) expect(id).not.toMatch(/^client_/);
    expect(new Set(ids).size).toBe(4);

    const second = stabilizeDocumentIds(first, first);
    expect(second.parameters.properties[0]!.properties![0]!.id).toBe(ids[1]);
    expect(second.parameters.properties[1]!.items!.id).toBe(ids[3]);
  });

  it("never keeps one id on two rows", () => {
    const first = stabilizeDocumentIds(withParameters([prop("order", { type: "object", properties: [prop("id")] })]));
    const kept = first.parameters.properties[0]!.properties![0]!.id!;
    const copied = stabilizeDocumentIds(withParameters([
      prop("order", { id: first.parameters.properties[0]!.id, type: "object", properties: [prop("id", { id: kept }), prop("copy", { id: kept })] }),
    ]), first);
    const children = copied.parameters.properties[0]!.properties!;
    expect(children[0]!.id).toBe(kept);
    expect(children[1]!.id).not.toBe(kept);
  });
});
