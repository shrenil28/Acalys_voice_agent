import { createSchemaProperty, type SchemaProperty, type SchemaPropertyType } from "@/types/acalys-tool";

/**
 * JSON Schema import and export for a Tool's parameters (owner decision, 15 September 2026: nested
 * builder rows are the stored model, with a pasted-schema import and a read-only export).
 *
 * Import is not a second model: a pasted schema is converted onto builder rows, and every keyword the
 * builder cannot represent is reported by its path -- never silently dropped. Export mirrors what the
 * server publishes to the model.
 */

export const MAX_PARAMETER_DEPTH = 5;

const TYPES: readonly SchemaPropertyType[] = ["string", "integer", "number", "boolean", "object", "array"];
const REPRESENTED = new Set(["type", "description", "enum", "properties", "required", "items", "pattern", "format", "additionalProperties"]);

export type JsonSchemaImport =
  | { ok: true; properties: SchemaProperty[]; locked: boolean; unsupported: string[] }
  | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function importParameterJsonSchema(text: string): JsonSchemaImport {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false, error: "This is not valid JSON." };
  }
  if (!isRecord(root) || (root.type !== undefined && root.type !== "object") || (root.properties !== undefined && !isRecord(root.properties))) {
    return { ok: false, error: "A Tool's parameters must be a JSON Schema object with properties." };
  }
  const unsupported: string[] = [];
  const properties = convertProperties(root, "", 0, unsupported);
  if (properties === null) return { ok: false, error: `Parameters can nest at most ${MAX_PARAMETER_DEPTH} levels.` };
  return { ok: true, properties, locked: root.additionalProperties === false, unsupported };
}

function convertProperties(node: Record<string, unknown>, path: string, depth: number, unsupported: string[]): SchemaProperty[] | null {
  for (const key of Object.keys(node)) {
    if (!REPRESENTED.has(key)) unsupported.push(`${path || "/"}${path ? "/" : ""}${key}`);
  }
  const definitions = isRecord(node.properties) ? node.properties : {};
  const required = new Set(Array.isArray(node.required) ? node.required.filter((name): name is string => typeof name === "string") : []);
  const rows: SchemaProperty[] = [];
  for (const [name, definition] of Object.entries(definitions)) {
    const row = convertProperty(name, definition, `${path}/properties/${name}`, depth + 1, unsupported);
    if (row === null) return null;
    rows.push({ ...row, required: required.has(name) });
  }
  return rows;
}

function convertProperty(name: string, definition: unknown, path: string, depth: number, unsupported: string[]): SchemaProperty | null {
  // A top-level property is depth 1; the server publishes at most five levels.
  if (depth > MAX_PARAMETER_DEPTH) return null;
  const row: SchemaProperty = { ...createSchemaProperty(), name };
  if (!isRecord(definition)) {
    unsupported.push(path);
    return row;
  }
  let type = definition.type;
  if (Array.isArray(type)) {
    // A union such as ["string", "null"]: the builder holds one type, so the first non-null is kept.
    unsupported.push(`${path}/type`);
    type = type.find((candidate) => candidate !== "null");
  }
  row.type = TYPES.includes(type as SchemaPropertyType) ? (type as SchemaPropertyType) : "string";
  if (typeof type === "string" && !TYPES.includes(type as SchemaPropertyType)) unsupported.push(`${path}/type`);
  if (typeof definition.description === "string") row.description = definition.description;
  if (Array.isArray(definition.enum)) {
    row.enumValues = definition.enum.map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
  }
  if (typeof definition.pattern === "string") row.pattern = definition.pattern;
  if (typeof definition.format === "string") row.format = definition.format;

  for (const key of Object.keys(definition)) {
    if (!REPRESENTED.has(key)) unsupported.push(`${path}/${key}`);
  }
  if (row.type === "object" && isRecord(definition.properties)) {
    const children = convertProperties({ properties: definition.properties, required: definition.required }, path, depth, unsupported);
    if (children === null) return null;
    row.properties = children;
  }
  if (row.type === "array" && definition.items !== undefined) {
    const items = convertProperty("item", definition.items, `${path}/items`, depth + 1, unsupported);
    if (items === null) return null;
    row.items = items;
  }
  return row;
}

/** The JSON Schema the server publishes to the model for these rows, for a read-only view. */
export function exportParameterJsonSchema(properties: readonly SchemaProperty[], strict: boolean): string {
  const objectSchema = (rows: readonly SchemaProperty[]): Record<string, unknown> => {
    const output: Record<string, unknown> = {};
    const required: string[] = [];
    for (const row of rows) {
      output[row.name] = propertySchema(row);
      if (row.required) required.push(row.name);
    }
    return { type: "object", properties: output, ...(required.length ? { required } : {}), additionalProperties: !strict };
  };
  const propertySchema = (row: SchemaProperty): Record<string, unknown> => {
    const schema: Record<string, unknown> = {
      type: row.type,
      ...(row.description.trim() ? { description: row.description } : {}),
      ...(row.enumValues.length ? { enum: row.enumValues } : {}),
      ...(row.pattern ? { pattern: row.pattern } : {}),
      ...(row.format ? { format: row.format } : {}),
    };
    if (row.type === "object" && row.properties?.length) {
      const nested = objectSchema(row.properties);
      schema.properties = nested.properties;
      if (nested.required) schema.required = nested.required;
      schema.additionalProperties = nested.additionalProperties;
    }
    if (row.type === "array" && row.items) schema.items = propertySchema(row.items);
    return schema;
  };
  return JSON.stringify(objectSchema(properties), null, 2);
}
