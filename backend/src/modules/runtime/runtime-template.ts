/**
 * Rendering `{{ path }}` against the variables a call has accumulated.
 *
 * Deliberately not a general template language. This runs on a live turn, on data a caller
 * and a model between them can influence, so it has no loops, no conditionals, no filters and
 * no way to reach anything but the variables it is handed. What it does support is the shape
 * people actually write: dotted paths and array indexes, `{{ customer.orders[0].id }}`.
 */

/** Bounded so one expression cannot walk an arbitrarily deep structure on every turn. */
const MAX_PATH_SEGMENTS = 12;
const MAX_RENDERED_LENGTH = 16_000;
const MAX_PLACEHOLDERS = 100;

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\d{1,6}\]))*)\s*\}\}/g;
const POLLUTING = new Set(["__proto__", "constructor", "prototype"]);

/** Splits `a.b[0].c` into `["a","b","0","c"]`, or null if it is not a path this will walk. */
export function parseTemplatePath(path: string): string[] | null {
  const segments: string[] = [];
  for (const part of path.split(".")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[\d{1,6}\])*)$/.exec(part);
    if (!match) return null;
    segments.push(match[1]!);
    for (const index of match[2]!.matchAll(/\[(\d{1,6})\]/g)) segments.push(index[1]!);
    if (segments.length > MAX_PATH_SEGMENTS) return null;
  }
  return segments.length > 0 ? segments : null;
}

/** Own properties and real array indexes only, so a path cannot reach a prototype. */
export function readTemplatePath(source: unknown, path: string): unknown {
  const segments = parseTemplatePath(path);
  if (!segments) return undefined;

  let current: unknown = source;
  for (const segment of segments) {
    if (POLLUTING.has(segment)) return undefined;
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** How a resolved value appears once substituted into text. */
function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * Substitutes every placeholder it recognises.
 *
 * An unresolvable placeholder becomes an empty string rather than being left as `{{name}}`:
 * the alternative is a caller hearing the literal braces read aloud, which is worse than a
 * gap. Anything that is not a placeholder this understands is left exactly as written.
 */
export function renderTemplate(template: string, variables: Record<string, unknown>): string {
  let replacements = 0;
  const rendered = template.replace(PLACEHOLDER, (whole, path: string) => {
    if (replacements >= MAX_PLACEHOLDERS) return whole;
    replacements += 1;
    return stringify(readTemplatePath(variables, path));
  });
  return rendered.length > MAX_RENDERED_LENGTH ? rendered.slice(0, MAX_RENDERED_LENGTH) : rendered;
}
