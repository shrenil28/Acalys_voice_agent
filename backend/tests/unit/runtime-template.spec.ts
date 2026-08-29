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

  it("preserves an unknown output variable literally", () => {
    expect(renderTemplate("Hello {{missing}}.", variables)).toBe("Hello {{missing}}.");
  });

  it("supports Liquid filters, conditions and loops", () => {
    const template = "{% if active %}{{ name | upcase }}:{% for order in customer.orders %} {{ order.id }}{% endfor %}{% endif %}";
    expect(renderTemplate(template, variables)).toBe("ADA: ord_1 ord_2");
  });

  it("keeps missing condition variables false while preserving missing output variables", () => {
    expect(renderTemplate("{% if missing %}yes{% else %}no{% endif %} {{missing}}", variables))
      .toBe("no {{missing}}");
  });

  it("renders Liquid date values in UTC", () => {
    expect(renderTemplate('{{ value | date: "%Y-%m-%d %H:%M" }}', { value: "2026-08-28T19:35:00Z" }))
      .toBe("2026-08-28 19:35");
  });

  it("does not let a variable's own value become a placeholder", () => {
    // Otherwise a caller could say a variable name aloud and have it expanded.
    const injected = { name: "{{customer.tier}}" };
    expect(renderTemplate("{{name}}", injected)).toBe("{{customer.tier}}");
  });

  it("bounds how much one template can produce", () => {
    const huge = { blob: "x".repeat(50_000) };
    expect(renderTemplate("{{blob}}", huge).length).toBeLessThanOrEqual(64_000);
  });

  it("bounds how many placeholders one template can expand", () => {
    const template = "{{missing}}".repeat(500);
    // Beyond the cap the placeholder is left alone rather than expanded.
    expect(renderTemplate(template, variables)).toContain("{{missing}}");
  });

  /**
   * Templates are authored by tenants and rendered server-side, so the partial tags are a file
   * read primitive unless the engine is denied a filesystem.
   *
   * `dynamicPartials: false` only stops a VARIABLE filename. A literal one still resolved
   * against the working directory, which is where .env lives, and the rendered result reaches a
   * caller's ear, the model provider, an outbound tool body and the Call artifact.
   */
  it("cannot read a file through a partial tag", () => {
    for (const template of [
      "{% include package.json %}",
      "{% render package.json %}",
      "{% layout package.json %}",
      "{% include .env %}",
      "{% include src/config/env.ts %}",
      "{% include ../../../etc/hostname %}",
    ]) {
      const rendered = renderTemplate(template, variables);
      // The tag is inert: it renders to nothing or is left as authored, never to file content.
      expect(rendered).not.toMatch(/@acalys\/backend/);
      expect(rendered).not.toMatch(/DATABASE_URL|REDIS_URL|SHARED_SECRET/);
      expect(rendered).not.toMatch(/compilerOptions/);
    }
  });

  it("still renders ordinary variables and conditionals", () => {
    // Non-vacuity for the test above: denying partials must not disable the engine.
    expect(renderTemplate("Hello {{name}}", variables)).toBe("Hello Ada");
    expect(renderTemplate("{% if active %}yes{% endif %}", variables)).toBe("yes");
    expect(renderTemplate("{% for order in customer.orders %}{{order.id}};{% endfor %}", variables))
      .toBe("ord_1;ord_2;");
  });
});
