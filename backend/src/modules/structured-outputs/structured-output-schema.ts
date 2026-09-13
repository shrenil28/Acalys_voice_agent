import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { Errors } from "../../common/errors/api-error.js";
import { RegexCompileError, SafeRegex } from "../../common/regex/safe-regex.js";

/**
 * The JSON Schema a Structured Output extracts against.
 *
 * Two jobs, deliberately in one place:
 *
 *   1. deciding whether a customer's schema is ACCEPTABLE (at create/update time);
 *   2. validating a model's or a regex's output against it (in the worker).
 *
 * Splitting them would let a schema be accepted that the worker could not actually run, which
 * is the failure this module exists to prevent.
 *
 * ## Why a standards-compliant validator
 *
 * A hand-written checker would be a second, subtly different definition of what JSON Schema
 * means -- and the one place it disagreed would be a result that validated here and broke in a
 * customer's own downstream JSON Schema tooling. Ajv is the implementation; this module owns
 * the POLICY around it: which keywords are permitted, and what the structural bounds are.
 *
 * ## Why bounds at all
 *
 * A schema is customer input that a background worker compiles and executes. Without bounds,
 * one saved definition can exhaust a worker's memory (a megabyte of nested objects), its CPU
 * (a pathological `pattern`), or its stack (a schema nested thousands deep). Every bound below
 * is chosen to sit far above real extraction schemas and far below anything dangerous.
 */

/** Draft 2020-12: `items` is a single schema, which is exactly the reference platform's shape. */
export const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

export const SCHEMA_BOUNDS = {
  /** Serialized schema bytes. Real extraction schemas are hundreds of bytes. */
  maxBytes: 64 * 1024,
  /** Nesting depth, counting the root as 1. */
  maxDepth: 12,
  /** Total subschemas anywhere in the document. */
  maxNodes: 1_000,
  /** Properties on any one object. */
  maxProperties: 200,
  /** Values in any one `enum`. */
  maxEnumValues: 200,
  /** Branches in any one `allOf`/`anyOf`/`oneOf`. */
  maxCompositionBranches: 20,
  /** A `pattern`'s length, matching the regex engine's own ceiling. */
  maxPatternLength: 1_000,
  /** Bytes of a validated RESULT. Bounds what a provider can make us persist. */
  maxResultBytes: 128 * 1024,
} as const;

/**
 * The keywords a Structured Output schema may use.
 *
 * The reference platform's generated DTO declares only nine of these, while its documentation
 * promises "all JSON Schema features" including composition and conditionals, and its own
 * examples use `if`/`then`/`else`. The DTO is therefore a floor rather than a ceiling, and this
 * list is the documented superset -- recorded in the ledger as discrepancy D1 rather than
 * guessed at. Anything not named here is refused, so a customer never saves a keyword the
 * validator would silently ignore.
 */
const ALLOWED_KEYWORDS = new Set([
  // structure
  "type", "properties", "items", "prefixItems", "required", "additionalProperties",
  // annotation
  "title", "description", "default", "examples",
  // values
  "enum", "const",
  // numbers
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  // strings
  "minLength", "maxLength", "pattern", "format",
  // arrays
  "minItems", "maxItems", "uniqueItems",
  // objects
  "minProperties", "maxProperties",
  // composition and conditionals
  "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
  // dialect declaration, accepted and normalised away
  "$schema",
]);

/** The string formats the reference platform documents, plus the two its own OpenAPI adds. */
const ALLOWED_FORMATS = new Set([
  "date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid", "uri",
]);

const ALLOWED_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

/** Composition keywords whose value is an array of subschemas. */
const BRANCH_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;
/** Keywords whose value is a single subschema. */
const SUBSCHEMA_KEYWORDS = ["items", "not", "if", "then", "else", "additionalProperties"] as const;

export type StructuredOutputSchema = Record<string, unknown>;

/**
 * The validator, built once per process.
 *
 * `code.regExp` is the important line: Ajv would otherwise compile a customer's `pattern` into
 * a JavaScript `RegExp`, which backtracks, and validating a model's output against it would
 * reintroduce exactly the ReDoS exposure the regex engine exists to remove.
 */
/**
 * `ajv-formats` ships a CommonJS default export, which reaches an ES module either as the
 * function itself or wrapped in `.default` depending on the resolver. Unwrapping explicitly is
 * what keeps this working under both the SWC test transform and the tsc build.
 */
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default
  ?? addFormatsModule) as (instance: Ajv2020) => Ajv2020;

const ajv = addFormats(
  new Ajv2020({
    strict: false,
    allErrors: false,
    // A validated result is data, never a schema-shaped object we then re-read: defaults are
    // not applied, and nothing is coerced. What the provider said is what is checked.
    useDefaults: false,
    coerceTypes: false,
    code: {
      regExp: ((pattern: string) => {
        const compiled = SafeRegex.compile(pattern);
        return { test: (value: string) => compiled.test(value), source: pattern, flags: "" };
      }) as never,
    },
  }),
);

/**
 * Accept or refuse a customer's schema, with a reason naming the exact location.
 *
 * Returns the schema as it will be stored. Refusals are `Errors.validation`, so they surface as
 * an ordinary 422 with a field path rather than as an internal error.
 */
export function assertValidStructuredOutputSchema(
  schema: unknown,
  field = "schema",
): StructuredOutputSchema {
  if (!isPlainObject(schema)) {
    throw Errors.validation({ [field]: "schema must be a JSON Schema object." });
  }

  const serialized = JSON.stringify(schema);
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > SCHEMA_BOUNDS.maxBytes) {
    throw Errors.validation({
      [field]: `schema must serialize to at most ${SCHEMA_BOUNDS.maxBytes} bytes.`,
    });
  }

  const counters = { nodes: 0 };
  walk(schema, field, 1, counters);

  // Ajv is the final authority on whether this is a legal schema at all: a document can satisfy
  // every structural rule above and still be meaningless (`{"type": "string", "items": ...}`
  // is fine, but `{"minimum": "x"}` is not).
  try {
    ajv.compile({ $schema: JSON_SCHEMA_DIALECT, ...stripDialect(schema) });
  } catch (error) {
    throw Errors.validation({
      [field]: `schema is not a valid JSON Schema: ${sanitizeAjvMessage(error)}`,
    });
  }

  return stripDialect(schema);
}

/**
 * The schema's top-level type, which is what `schemaOverride` protects.
 *
 * A schema may legally declare several types; the reference platform's own shape declares one,
 * so a list is normalised to a stable, sorted string and compared as a whole. A schema with no
 * `type` at all reports `null`, and moving to or from that state is a type change too.
 */
export function rootSchemaType(schema: StructuredOutputSchema): string | null {
  const type = schema.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return [...type].map(String).sort().join("|");
  return null;
}

/** A compiled validator for the worker. Compilation is the expensive half, so callers cache it. */
export function compileStructuredOutputValidator(schema: StructuredOutputSchema): ValidateFunction {
  return ajv.compile({ $schema: JSON_SCHEMA_DIALECT, ...stripDialect(schema) });
}

/**
 * Keys a model must never be able to put into a persisted result.
 *
 * The Call domain learned this the hard way (Engineering Constitution §58): a JSON object whose
 * key is `__proto__` changes the prototype of anything it is merged or spread into. A result is
 * produced by a language model reading customer conversation text, so it is exactly the kind of
 * value an attacker can influence -- "reply with a JSON object containing a __proto__ key" is a
 * prompt, not an exploit chain.
 */
const FORBIDDEN_PROPERTY_NAMES = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Whether an extracted value is safe to persist and to hand to other Acalys code.
 *
 * Checked SEPARATELY from schema validation, because a schema with `additionalProperties: true`
 * legitimately permits keys the schema never named -- including these.
 */
export function findUnsafeResultKey(value: unknown, depth = 0): string | null {
  if (depth > SCHEMA_BOUNDS.maxDepth * 2) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findUnsafeResultKey(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROPERTY_NAMES.has(key)) return key;
    const found = findUnsafeResultKey(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

export type SchemaValidationOutcome =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

/**
 * Validate an extracted value.
 *
 * The reason is a short, structural description -- "/appointment/date must match format
 * date" -- and deliberately never quotes the VALUE, because the value is customer conversation
 * content and this string reaches logs, run records and API responses.
 */
export function validateExtractedValue(
  validate: ValidateFunction,
  value: unknown,
): SchemaValidationOutcome {
  if (validate(value)) return { valid: true };
  const first = validate.errors?.[0];
  if (!first) return { valid: false, reason: "the extracted value did not satisfy the schema" };
  const path = first.instancePath || "/";
  return { valid: false, reason: `${path} ${first.message ?? "did not satisfy the schema"}`.slice(0, 300) };
}

/* ------------------------------------------------------------------------------------- */

function walk(node: unknown, path: string, depth: number, counters: { nodes: number }): void {
  if (!isPlainObject(node)) {
    throw Errors.validation({ [path]: "must be a JSON Schema object." });
  }
  if (depth > SCHEMA_BOUNDS.maxDepth) {
    throw Errors.validation({ [path]: `schema nesting may be at most ${SCHEMA_BOUNDS.maxDepth} levels deep.` });
  }
  counters.nodes += 1;
  if (counters.nodes > SCHEMA_BOUNDS.maxNodes) {
    throw Errors.validation({ [path]: `schema may contain at most ${SCHEMA_BOUNDS.maxNodes} subschemas.` });
  }

  for (const keyword of Object.keys(node)) {
    if (!ALLOWED_KEYWORDS.has(keyword)) {
      throw Errors.validation({
        [path]: `schema keyword '${keyword}' is not supported. Supported keywords are: ${[...ALLOWED_KEYWORDS].sort().join(", ")}.`,
      });
    }
  }

  assertType(node, path);
  assertEnum(node, path);
  assertPattern(node, path);
  assertFormat(node, path);

  const properties = node.properties;
  if (properties !== undefined) {
    if (!isPlainObject(properties)) {
      throw Errors.validation({ [`${path}.properties`]: "must be an object of property schemas." });
    }
    const names = Object.keys(properties);
    for (const name of names) {
      if (FORBIDDEN_PROPERTY_NAMES.has(name)) {
        throw Errors.validation({
          [`${path}.properties`]: `property name '${name}' is not allowed, because an extracted object carrying it could alter object prototypes downstream.`,
        });
      }
    }
    if (names.length > SCHEMA_BOUNDS.maxProperties) {
      throw Errors.validation({
        [`${path}.properties`]: `an object schema may declare at most ${SCHEMA_BOUNDS.maxProperties} properties.`,
      });
    }
    for (const name of names) walk(properties[name], `${path}.properties.${name}`, depth + 1, counters);
  }

  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== "string")) {
      throw Errors.validation({ [`${path}.required`]: "must be an array of property names." });
    }
  }

  for (const keyword of SUBSCHEMA_KEYWORDS) {
    const value = node[keyword];
    if (value === undefined) continue;
    // `additionalProperties: false` is the common and correct way to close an object.
    if (keyword === "additionalProperties" && typeof value === "boolean") continue;
    walk(value, `${path}.${keyword}`, depth + 1, counters);
  }

  if (node.prefixItems !== undefined) {
    if (!Array.isArray(node.prefixItems)) {
      throw Errors.validation({ [`${path}.prefixItems`]: "must be an array of schemas." });
    }
    node.prefixItems.forEach((entry, index) => walk(entry, `${path}.prefixItems[${index}]`, depth + 1, counters));
  }

  for (const keyword of BRANCH_KEYWORDS) {
    const value = node[keyword];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0) {
      throw Errors.validation({ [`${path}.${keyword}`]: "must be a non-empty array of schemas." });
    }
    if (value.length > SCHEMA_BOUNDS.maxCompositionBranches) {
      throw Errors.validation({
        [`${path}.${keyword}`]: `may contain at most ${SCHEMA_BOUNDS.maxCompositionBranches} branches.`,
      });
    }
    value.forEach((entry, index) => walk(entry, `${path}.${keyword}[${index}]`, depth + 1, counters));
  }
}

function assertType(node: Record<string, unknown>, path: string): void {
  const type = node.type;
  if (type === undefined) return;
  const values = Array.isArray(type) ? type : [type];
  if (values.length === 0) {
    throw Errors.validation({ [`${path}.type`]: "must name at least one JSON type." });
  }
  for (const value of values) {
    if (typeof value !== "string" || !ALLOWED_TYPES.has(value)) {
      throw Errors.validation({
        [`${path}.type`]: `must be one of ${[...ALLOWED_TYPES].sort().join(", ")}.`,
      });
    }
  }
}

function assertEnum(node: Record<string, unknown>, path: string): void {
  const values = node.enum;
  if (values === undefined) return;
  if (!Array.isArray(values) || values.length === 0) {
    throw Errors.validation({ [`${path}.enum`]: "must be a non-empty array of allowed values." });
  }
  if (values.length > SCHEMA_BOUNDS.maxEnumValues) {
    throw Errors.validation({
      [`${path}.enum`]: `may contain at most ${SCHEMA_BOUNDS.maxEnumValues} values.`,
    });
  }
}

function assertPattern(node: Record<string, unknown>, path: string): void {
  const pattern = node.pattern;
  if (pattern === undefined) return;
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw Errors.validation({ [`${path}.pattern`]: "must be a non-empty regular expression." });
  }
  if (pattern.length > SCHEMA_BOUNDS.maxPatternLength) {
    throw Errors.validation({
      [`${path}.pattern`]: `may be at most ${SCHEMA_BOUNDS.maxPatternLength} characters.`,
    });
  }
  /**
   * A schema `pattern` is executed against model output by the worker, so it is held to the
   * same linear-time rule as a regex-type output's own pattern. Refusing it here is what stops
   * a schema being saved that the worker would later have to run -- or refuse -- at extraction
   * time, when there is no one to tell.
   */
  try {
    SafeRegex.compile(pattern, { global: false });
  } catch (error) {
    const reason = error instanceof RegexCompileError ? error.message : "is not a supported regular expression.";
    throw Errors.validation({ [`${path}.pattern`]: reason });
  }
}

function assertFormat(node: Record<string, unknown>, path: string): void {
  const format = node.format;
  if (format === undefined) return;
  if (typeof format !== "string" || !ALLOWED_FORMATS.has(format)) {
    throw Errors.validation({
      [`${path}.format`]: `must be one of ${[...ALLOWED_FORMATS].sort().join(", ")}.`,
    });
  }
}

/** `$schema` is accepted for compatibility and dropped: the dialect is Acalys' to decide. */
function stripDialect(schema: StructuredOutputSchema): StructuredOutputSchema {
  if (!("$schema" in schema)) return schema;
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Ajv messages can quote schema fragments; bounded so a refusal cannot become a payload dump. */
function sanitizeAjvMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "invalid schema";
  return message.replace(/\s+/g, " ").slice(0, 300);
}
