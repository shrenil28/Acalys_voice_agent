import { describe, expect, it } from "vitest";
import {
  MAX_ALIAS_RESULT_LENGTH,
  aliasExpressionIssue,
  renderAliasExpression,
} from "../../src/modules/runtime/response-alias.js";

/*
 * Alias expressions (owner decision, 15 September 2026): Liquid over the variables extracted from this
 * response only, rendered strictly -- a missing value fails rather than rendering empty -- into a
 * length-capped string.
 */

describe("rendering an alias expression", () => {
  const extracted = new Map<string, unknown>([["first", "Ada"], ["last", "Lovelace"], ["order.total", 42]]);

  it("composes extracted values into a string", () => {
    expect(renderAliasExpression("{{ first }} {{ last }}", extracted)).toEqual({ ok: true, value: "Ada Lovelace" });
    expect(renderAliasExpression("Total: {{ order.total }}", extracted)).toEqual({ ok: true, value: "Total: 42" });
  });

  it("fails on a value this response did not provide, instead of rendering it empty", () => {
    expect(renderAliasExpression("{{ first }} {{ middle }}", extracted))
      .toEqual({ ok: false, reason: "references a value this response did not provide" });
  });

  it("caps the result", () => {
    const long = new Map<string, unknown>([["text", "x".repeat(MAX_ALIAS_RESULT_LENGTH * 2)]]);
    const rendered = renderAliasExpression("{{ text }}", long);
    expect(rendered.ok && rendered.value.length).toBe(MAX_ALIAS_RESULT_LENGTH);
  });

  it("never lets an extracted name reach an object prototype", () => {
    expect(renderAliasExpression("{{ a }}", new Map([["__proto__.polluted", "yes"]]))).toMatchObject({ ok: false });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("publishing an alias expression", () => {
  it("accepts an expression over this response's extracted variables", () => {
    expect(aliasExpressionIssue("{{ first }} {{ last }}", ["first", "last"])).toBeNull();
    expect(aliasExpressionIssue("{{ order.total }}", ["order.total"])).toBeNull();
  });

  it("refuses an expression that reaches beyond the response, is empty, or does not parse", () => {
    expect(aliasExpressionIssue("{{ customer.number }}", ["first"])).toBe("alias_expression_unknown_variable");
    expect(aliasExpressionIssue("   ", ["first"])).toBe("alias_expression_length");
    expect(aliasExpressionIssue("{% if %}", ["first"])).toBe("alias_expression_invalid");
  });
});
