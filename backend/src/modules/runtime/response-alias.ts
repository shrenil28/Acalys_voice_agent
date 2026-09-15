import { referencedTemplateVariables, renderTemplateStrict, validateTemplate } from "./runtime-template.js";

/**
 * Alias expressions over a Tool response (Function Tool parity P4; owner decision, 15 September 2026).
 *
 * An alias either copies a response path to a variable name (`from`), or renders a Liquid `expression`
 * over the variables extracted from THIS response -- never the call's other variables. Rendering is
 * strict: a reference to a value this response did not provide fails the extraction rather than
 * producing an empty string. The result is always a string, capped in length.
 */

export const MAX_ALIAS_EXPRESSION_LENGTH = 2_000;
export const MAX_ALIAS_RESULT_LENGTH = 4_000;

/** Why an expression cannot be published against these extracted variable names, or null. */
export function aliasExpressionIssue(expression: string, extractedNames: readonly string[]): string | null {
  if (!expression.trim() || expression.length > MAX_ALIAS_EXPRESSION_LENGTH) return "alias_expression_length";
  if (!validateTemplate(expression).valid) return "alias_expression_invalid";
  const known = new Set(extractedNames.map((name) => name.split(".")[0]));
  const referenced = referencedTemplateVariables(expression);
  if (referenced.some((name) => !known.has(name.split(".")[0]!))) return "alias_expression_unknown_variable";
  return null;
}

/** Renders one alias expression over the values extracted from this response. */
export function renderAliasExpression(
  expression: string,
  extracted: ReadonlyMap<string, unknown>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const scope: Record<string, unknown> = {};
  for (const [name, value] of extracted) {
    const parts = name.split(".");
    let cursor: Record<string, unknown> = scope;
    for (const part of parts.slice(0, -1)) {
      if (part === "__proto__" || part === "constructor" || part === "prototype") return { ok: false, reason: "is not a valid expression" };
      const next = cursor[part];
      if (next === null || typeof next !== "object" || Array.isArray(next)) cursor[part] = {};
      cursor = cursor[part] as Record<string, unknown>;
    }
    const leaf = parts.at(-1)!;
    if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") return { ok: false, reason: "is not a valid expression" };
    cursor[leaf] = value;
  }
  const rendered = renderTemplateStrict(expression, scope);
  if (!rendered.ok) {
    return {
      ok: false,
      reason: rendered.reason === "unresolved_variables"
        ? "references a value this response did not provide"
        : "is not a valid expression",
    };
  }
  return { ok: true, value: rendered.text.slice(0, MAX_ALIAS_RESULT_LENGTH) };
}
