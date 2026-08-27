import { describe, expect, it } from "vitest";
import {
  parseTemplatePath,
  readTemplatePath,
  renderTemplate,
} from "../../src/modules/runtime/runtime-template.js";

/**
 * Rendering runs on a live turn against data a caller and a model can influence, so the
 * interesting cases are the hostile ones, not the happy path.
 */

const variables = {
  name: "Ada",
  count: 3,
  active: true,
  customer: { tier: "gold", orders: [{ id: "ord_1" }, { id: "ord_2" }] },
};

describe("readTemplatePath", () => {
  it("reads plain, nested and indexed paths", () => {
    expect(readTemplatePath(variables, "name")).toBe("Ada");
    expect(readTemplatePath(variables, "customer.tier")).toBe("gold");
    expect(readTemplatePath(variables, "customer.orders[1].id")).toBe("ord_2");
  });

  it("returns undefined rather than reaching a prototype", () => {
    expect(readTemplatePath(variables, "__proto__")).toBeUndefined();
    expect(readTemplatePath(variables, "constructor.prototype")).toBeUndefined();
    expect(readTemplatePath(variables, "customer.__proto__.tier")).toBeUndefined();
  });

  it("returns undefined for an out-of-range or missing member", () => {
    expect(readTemplatePath(variables, "customer.orders[9].id")).toBeUndefined();
    expect(readTemplatePath(variables, "customer.orders[0].missing")).toBeUndefined();
  });

  it("refuses a path deeper than it will walk", () => {
    const deep = Array.from({ length: 20 }, (_, index) => `a${index}`).join(".");
    expect(parseTemplatePath(deep)).toBeNull();
    expect(readTemplatePath(variables, deep)).toBeUndefined();
  });
});

describe("renderTemplate", () => {
  it("substitutes values and tolerates surrounding whitespace", () => {
    expect(renderTemplate("Hello {{name}}, tier {{ customer.tier }}.", variables))
      .toBe("Hello Ada, tier gold.");
  });

  it("renders numbers and booleans as themselves", () => {
    expect(renderTemplate("{{count}}/{{active}}", variables)).toBe("3/true");
  });

  /**
   * An unresolved placeholder becomes empty rather than staying as literal braces. A caller
   * hearing the braces read aloud is worse than hearing a gap.
   */
  it("renders an unknown variable as nothing", () => {
    expect(renderTemplate("Hello {{missing}}.", variables)).toBe("Hello .");
  });

  it("leaves text that is not a placeholder it understands exactly as written", () => {
    // No loops, no conditionals, no filters -- anything else is content, not syntax.
    const template = "{% for x in y %}{{ name | upcase }}{{ 1bad }}";
    expect(renderTemplate(template, variables)).toBe(template);
  });

  it("does not let a variable's own value become a placeholder", () => {
    // Otherwise a caller could say a variable name aloud and have it expanded.
    const injected = { name: "{{customer.tier}}" };
    expect(renderTemplate("{{name}}", injected)).toBe("{{customer.tier}}");
  });

  it("bounds how much one template can produce", () => {
    const huge = { blob: "x".repeat(50_000) };
    expect(renderTemplate("{{blob}}", huge).length).toBeLessThanOrEqual(16_000);
  });

  it("bounds how many placeholders one template can expand", () => {
    const template = "{{name}}".repeat(500);
    // Beyond the cap the placeholder is left alone rather than expanded.
    expect(renderTemplate(template, variables)).toContain("{{name}}");
  });
});
