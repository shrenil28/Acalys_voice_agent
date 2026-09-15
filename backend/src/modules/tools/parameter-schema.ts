/**
 * Function Tool parameter schemas (Function Tool parity P4; owner decisions, 15 September 2026).
 *
 * The stored model is builder rows: a property has a name, a type, a description, enum values and a
 * required flag; an `object` property may have child `properties` and an `array` property one `items`
 * definition, to a fixed depth. From those rows this module builds the JSON Schema the model sees, and
 * checks the model's arguments against it at every level before any request is sent.
 *
 * Enforced: `type` (including `integer`), `required`, `enum`, nested `properties`, array `items` and
 * `additionalProperties`. `pattern` is enforced only when it passes a bounded-pattern check, and only
 * against a length-capped string. `format` is advertised to the model as guidance and never enforced.
 *
 * Pure, and shared by publish validation, admission resolution and the runtime, so the three cannot
 * disagree about what a schema means.
 */

export const PARAMETER_TYPES = ["string", "integer", "number", "boolean", "object", "array"] as const;
export type ParameterType = (typeof PARAMETER_TYPES)[number];

/** How deep object properties and array items may nest below the top-level parameters. */
export const MAX_PARAMETER_DEPTH = 5;
/** Properties across every level of one schema, items definitions included. */
export const MAX_PARAMETER_NODES = 250;
export const MAX_PATTERN_LENGTH = 256;
/** A string longer than this never reaches a pattern, whatever the pattern is. */
export const MAX_PATTERN_INPUT_LENGTH = 10_000;
/** Advertised to the model; never enforced. */
export const PARAMETER_FORMATS = ["date-time", "date", "time", "email", "uri", "uuid", "hostname", "ipv4", "ipv6"] as const;

export type ParameterProperty = {
  readonly name: string;
  readonly type: string;
  readonly description: string;
  readonly enumValues: readonly string[];
  readonly required: boolean;
  readonly properties?: readonly ParameterProperty[];
  readonly items?: ParameterProperty;
  readonly pattern?: string;
  readonly format?: string;
};

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,255}$/;

/**
 * Whether a pattern is safe to run against a model's argument.
 *
 * A heuristic, not a proof: it refuses the constructs that make a backtracking engine go exponential
 * -- backreferences, lookbehind, a quantified group that contains a quantifier (`(a+)+`), and a
 * quantified alternation (`(a|ab)+`). The input length cap is the backstop for anything it misses.
 */
export function isBoundedPattern(pattern: string, maxLength = MAX_PATTERN_LENGTH): boolean {
  if (!pattern || pattern.length > maxLength) return false;
  try {
    new RegExp(pattern, "u");
  } catch {
    return false;
  }
  if (/\\[1-9]|\\k</.test(pattern)) return false;
  if (/\(\?<[=!]/.test(pattern)) return false;
  const group = String.raw`\((?:[^()\\]|\\.)*`;
  const quantifiedAfter = String.raw`(?:[^()\\]|\\.)*\)\s*[+*{]`;
  if (new RegExp(`${group}[+*}]${quantifiedAfter}`).test(pattern)) return false;
  if (new RegExp(`${group}\\|${quantifiedAfter}`).test(pattern)) return false;
  return true;
}

const INVALID = Symbol("invalid-parameter-schema");

/**
 * The JSON Schema one parameter block publishes to the model, or null when the rows cannot describe a
 * safe, unambiguous schema. A flat block produces exactly the shape it always has.
 */
export function toParameterJsonSchema(
  block: { readonly properties: readonly ParameterProperty[] },
  strict: boolean,
): Record<string, unknown> | null {
  let nodes = 0;
  const count = () => ++nodes <= MAX_PARAMETER_NODES;

  function objectSchema(properties: readonly ParameterProperty[], depth: number): Record<string, unknown> | typeof INVALID {
    const output: Record<string, unknown> = {};
    const required: string[] = [];
    for (const property of properties) {
      const name = property.name.trim();
      if (!NAME_PATTERN.test(name) || Object.hasOwn(output, name)) return INVALID;
      const schema = propertySchema(property, depth);
      if (schema === INVALID) return INVALID;
      output[name] = schema;
      if (property.required) required.push(name);
    }
    return {
      type: "object",
      properties: output,
      ...(required.length ? { required } : {}),
      additionalProperties: !strict,
    };
  }

  function propertySchema(property: ParameterProperty, depth: number): Record<string, unknown> | typeof INVALID {
    // A top-level property is depth 0, so depths 0-4 are the five levels a Tool's parameters may use.
    if (depth >= MAX_PARAMETER_DEPTH || !count()) return INVALID;
    if (!(PARAMETER_TYPES as readonly string[]).includes(property.type)) return INVALID;
    const type = property.type as ParameterType;
    const enumValues = coerceEnum(type, property.enumValues);
    if (enumValues === INVALID) return INVALID;

    const hasChildren = (property.properties?.length ?? 0) > 0;
    if (hasChildren && type !== "object") return INVALID;
    if (property.items && type !== "array") return INVALID;
    if ((property.pattern || property.format) && type !== "string") return INVALID;
    if (property.pattern && !isBoundedPattern(property.pattern)) return INVALID;
    if (property.format && !(PARAMETER_FORMATS as readonly string[]).includes(property.format)) return INVALID;

    const schema: Record<string, unknown> = {
      type,
      ...(property.description.trim() ? { description: property.description } : {}),
      ...(enumValues.length ? { enum: enumValues } : {}),
      ...(property.pattern ? { pattern: property.pattern } : {}),
      ...(property.format ? { format: property.format } : {}),
    };
    if (type === "object" && hasChildren) {
      const nested = objectSchema(property.properties!, depth + 1);
      if (nested === INVALID) return INVALID;
      Object.assign(schema, { properties: nested.properties, required: nested.required, additionalProperties: nested.additionalProperties });
      if (!nested.required) delete schema.required;
    }
    if (type === "array" && property.items) {
      const items = propertySchema(property.items, depth + 1);
      if (items === INVALID) return INVALID;
      schema.items = items;
    }
    return schema;
  }

  const root = objectSchema(block.properties, 0);
  return root === INVALID ? null : root;
}

function coerceEnum(type: ParameterType, values: readonly string[]): unknown[] | typeof INVALID {
  if (values.length === 0 || type === "string") return [...values];
  const output: unknown[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (type === "number" || type === "integer") {
      const value = Number(trimmed);
      if (!trimmed || !Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) return INVALID;
      output.push(value);
      continue;
    }
    if (type === "boolean") {
      if (trimmed !== "true" && trimmed !== "false") return INVALID;
      output.push(trimmed === "true");
      continue;
    }
    try {
      const value: unknown = JSON.parse(raw);
      const matches = type === "array"
        ? Array.isArray(value)
        : value !== null && typeof value === "object" && !Array.isArray(value);
      if (!matches) return INVALID;
      output.push(value);
    } catch {
      return INVALID;
    }
  }
  return output;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const compiledPatterns = new Map<string, RegExp>();

function patternMatches(pattern: string, value: string): boolean {
  if (value.length > MAX_PATTERN_INPUT_LENGTH || !isBoundedPattern(pattern)) return false;
  let compiled = compiledPatterns.get(pattern);
  if (!compiled) {
    compiled = new RegExp(pattern, "u");
    if (compiledPatterns.size < 1_000) compiledPatterns.set(pattern, compiled);
  }
  return compiled.test(value);
}

function matchesType(value: unknown, type: unknown): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isRecord(value);
  return false;
}

/**
 * Whether a value satisfies a schema built by `toParameterJsonSchema`, at every level. `format` is
 * never checked; a schema this module did not build (or one nested deeper than the limit) is refused.
 */
export function valueMatchesParameterSchema(value: unknown, schema: unknown, depth = 0): boolean {
  if (depth > MAX_PARAMETER_DEPTH + 1 || !isRecord(schema)) return false;
  if (!matchesType(value, schema.type)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => Object.is(candidate, value))) return false;
  if (typeof value === "string" && typeof schema.pattern === "string" && !patternMatches(schema.pattern, value)) return false;

  if (schema.type === "object" && isRecord(schema.properties) && isRecord(value)) {
    const definitions = schema.properties;
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.some((name) => typeof name !== "string" || !Object.hasOwn(value, name))) return false;
    if (schema.additionalProperties === false && Object.keys(value).some((name) => !Object.hasOwn(definitions, name))) return false;
    for (const [name, child] of Object.entries(value)) {
      const definition = definitions[name];
      // Undeclared keys are allowed only where the schema is open; they were refused above otherwise.
      if (definition === undefined) continue;
      if (!valueMatchesParameterSchema(child, definition, depth + 1)) return false;
    }
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items !== undefined) {
    if (!value.every((item) => valueMatchesParameterSchema(item, schema.items, depth + 1))) return false;
  }
  return true;
}
