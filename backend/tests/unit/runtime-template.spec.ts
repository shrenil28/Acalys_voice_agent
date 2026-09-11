import { describe, expect, it } from "vitest";
import { symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTemplatePath,
  readTemplatePath,
  renderTemplate,
  renderTemplateStrict,
} from "../../src/modules/runtime/runtime-template.js";
import * as templateModule from "../../src/modules/runtime/runtime-template.js";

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
  it("cannot read a file through a partial tag, however it is spelled", () => {
    // The point is NOT that each spelling is filtered. It is that every route ends at an FS
    // adapter that refuses, so a spelling nobody anticipated fails the same way.
    const templates = [
      // literal names in the working directory, where .env lives
      "{% include package.json %}", "{% render package.json %}", "{% layout package.json %}",
      "{% include .env %}", "{% render .env %}",
      "{% include 'package.json' %}", '{% include "package.json" %}',
      // whitespace control
      "{%- include .env -%}", "{%-include .env-%}",
      // relative traversal
      "{% include ../../../etc/hostname %}", "{% include ./../.env %}",
      "{% include ../backend/.env %}",
      // absolute
      "{% include /etc/hostname %}", "{% include /proc/self/environ %}",
      // encoded and double-encoded traversal
      "{% include %2e%2e%2f%2e%2e%2fetc%2fhostname %}",
      "{% include %252e%252e%252fetc%252fhostname %}",
      "{% include ..%2fetc%2fhostname %}",
      // backslash
      "{% include ..\\..\\.env %}", "{% include ..\\/.env %}",
      // null byte and extension confusion
      "{% include .env\u0000.liquid %}", "{% include .env.liquid %}",
      // nested / repeated
      "{% include package.json %}{% render .env %}",
      "{% for i in (1..2) %}{% include .env %}{% endfor %}",
    ];
    for (const template of templates) {
      const rendered = renderTemplate(template, variables);
      expect(rendered, template).not.toMatch(/@acalys\/backend/);
      expect(rendered, template).not.toMatch(/DATABASE_URL|REDIS_URL|CREDENTIAL_MASTER_KEY|SHARED_SECRET|THROTTLE_KEY_SECRET/);
      expect(rendered, template).not.toMatch(/compilerOptions|BEGIN [A-Z ]*PRIVATE KEY/);
    }
  });

  it("cannot follow a symlink that points outside the project", () => {
    const link = join(tmpdir(), `acalys-lfi-${process.pid}.link`);
    try {
      try { unlinkSync(link); } catch { /* first run */ }
      symlinkSync("/etc/hostname", link);
      const rendered = renderTemplate(`{% include ${link} %}`, variables);
      // Nothing resolves, so there is no link to follow.
      expect(rendered).toBe(`{% include ${link} %}`);
    } finally {
      try { unlinkSync(link); } catch { /* already gone */ }
    }
  });

  it("exposes no template API that takes a file path", () => {
    // A render-from-file entry point would bypass the tag route entirely, so the module must
    // not grow one without this test being reconsidered.
    const surface = Object.keys(templateModule).sort();
    expect(surface).toEqual([
      "parseTemplatePath", "readTemplatePath", "referencedTemplateVariables",
      "renderTemplate", "renderTemplateStrict", "validateTemplate",
    ]);
  });

  /**
   * Reconsidered, as the test above demands. `renderTemplateStrict` (the voicemail Tool's
   * renderer) takes a template STRING, never a path, and renders on the same engine whose FS
   * adapter refuses every read. It must fail closed on a partial exactly as the lenient one does
   * -- and because it reports errors rather than echoing the template, it must never return
   * anything a partial could have produced.
   */
  it("gives the strict renderer no route to a file either", () => {
    const templates = [
      "{% include .env %}", "{% render package.json %}", "{% layout package.json %}",
      "{%- include ../backend/.env -%}", "{% include /etc/hostname %}", "{% include /proc/self/environ %}",
      "Hi {{name}}. {% include .env %}",
    ];
    for (const template of templates) {
      expect(renderTemplateStrict(template, variables), template).toEqual({ ok: false, reason: "invalid_template" });
    }
    // Non-vacuity: the strict renderer still renders.
    expect(renderTemplateStrict("Hello {{name}}", variables)).toEqual({ ok: true, text: "Hello Ada" });
  });

  it("still renders ordinary variables and conditionals", () => {
    // Non-vacuity for the test above: denying partials must not disable the engine.
    expect(renderTemplate("Hello {{name}}", variables)).toBe("Hello Ada");
    expect(renderTemplate("{% if active %}yes{% endif %}", variables)).toBe("yes");
    expect(renderTemplate("{% for order in customer.orders %}{{order.id}};{% endfor %}", variables))
      .toBe("ord_1;ord_2;");
  });
});
