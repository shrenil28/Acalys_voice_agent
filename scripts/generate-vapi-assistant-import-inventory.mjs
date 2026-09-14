#!/usr/bin/env node
// Generates the Vapi Assistant import inventory: every field reachable from the reference
// platform's `CreateAssistantDTO`, as data.
//
// Why a separate generator from generate-vapi-model-inventory.mjs: that one records the model
// layer's capability floor and deliberately expands only model-layer schemas. The import converter
// covers the WHOLE Assistant (owner decision, 14 September 2026), so it needs every reachable
// schema, unfiltered -- and regenerating it must never silently change the model-layer inventory
// and the digests its coverage test pins.
//
// Usage:
//   node scripts/generate-vapi-assistant-import-inventory.mjs                 # fetch the live spec
//   node scripts/generate-vapi-assistant-import-inventory.mjs ./api-json.json # use a saved copy
//
// No dependencies. Output is deterministic for a given spec: schemas and fields in breadth-first
// order from CreateAssistantDTO, then spec property order.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SPEC_URL = "https://api.vapi.ai/api-json";
const ROOT_SCHEMA = "CreateAssistantDTO";
const OUTPUT = path.join(
  path.dirname(fileURLToPath(import.meta.url)), "..", "backend", "src", "modules", "assistant-import", "vapi-assistant-fields.generated.ts",
);

const refName = (ref) => ref.split("/").at(-1);

/** Every schema a property references, in document order, without duplicates. */
function referencedSchemas(node) {
  const names = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (typeof value.$ref === "string") {
        const name = refName(value.$ref);
        if (!names.includes(name)) names.push(name);
      }
      Object.values(value).forEach(walk);
    }
  };
  walk(node);
  return names;
}

/** The enum values a property accepts, wherever the spec put them (property, items, union members). */
function enumValues(prop) {
  const members = [prop, prop.items, ...(prop.oneOf ?? []), ...(prop.anyOf ?? []), ...(prop.allOf ?? []), ...(prop.items?.oneOf ?? [])].filter(Boolean);
  return [...new Set(members.flatMap((member) => member.enum ?? []))];
}

/**
 * The reference default as the spec states it: the `default` keyword, or an `@default` tag in the
 * description (how most of the reference platform's defaults are written).
 *
 * A tag becomes a value only when it reads as one exactly -- a number, true/false, a quoted string,
 * or a JSON literal. Anything else ("5 seconds", "{ position: -1 }") is kept as `defaultText` and
 * never compared: an unreadable default must not make a field look unchanged.
 */
function defaultOf(prop) {
  if (prop.default !== undefined) return { default: prop.default };
  const match = /@default\s+([^\n]+)/.exec(prop.description ?? "");
  if (!match) return {};
  const text = match[1].trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return { default: Number(text) };
  if (text === "true" || text === "false") return { default: text === "true" };
  const quoted = /^'([^']*)'$|^"([^"]*)"$/.exec(text);
  if (quoted) return { default: quoted[1] ?? quoted[2] };
  try {
    return { default: JSON.parse(text) };
  } catch {
    return { defaultText: text };
  }
}

/** The JSON type the property carries, looking through a single-member `allOf` wrapper. */
function jsonType(prop) {
  if (prop.type) return prop.type;
  if (prop.$ref || prop.allOf || prop.oneOf || prop.anyOf) return "object";
  return "unknown";
}

async function loadSpec(source) {
  if (source) return readFile(source, "utf8");
  const response = await fetch(SPEC_URL);
  if (!response.ok) throw new Error(`Fetching ${SPEC_URL} failed with HTTP ${response.status}.`);
  return response.text();
}

const raw = await loadSpec(process.argv[2]);
const spec = JSON.parse(raw);
const schemas = spec.components?.schemas;
if (!schemas?.[ROOT_SCHEMA]?.properties) {
  throw new Error(`The spec no longer exposes ${ROOT_SCHEMA}; the generator needs updating.`);
}

const order = [];
const seen = new Set();
const queue = [ROOT_SCHEMA];
while (queue.length > 0) {
  const name = queue.shift();
  if (seen.has(name) || !schemas[name]) continue;
  seen.add(name);
  order.push(name);
  for (const prop of Object.values(schemas[name].properties ?? {})) {
    for (const child of referencedSchemas(prop)) if (!seen.has(child)) queue.push(child);
  }
}

const fields = [];
for (const schema of order) {
  const required = new Set(schemas[schema].required ?? []);
  for (const [field, prop] of Object.entries(schemas[schema].properties ?? {})) {
    fields.push({
      schema,
      field,
      required: required.has(field),
      type: jsonType(prop),
      refs: referencedSchemas(prop).filter((name) => schemas[name]),
      enum: enumValues(prop),
      // The reference default, when the spec states one. A field left at its default changes nothing,
      // so omitting it on import is never blocking.
      ...defaultOf(prop),
    });
  }
}

/**
 * How each union member is recognised in a pasted object: the property whose single enum value
 * differs across the members. A union with no such property is listed with `property: null`, and
 * the converter must decide those members structurally -- recorded rather than guessed here.
 */
const unions = [];
const unionKeys = new Set();
for (const entry of fields) {
  if (entry.refs.length < 2) continue;
  const key = entry.refs.join(",");
  if (unionKeys.has(key)) continue;
  unionKeys.add(key);
  let discriminator = null;
  for (const property of ["provider", "type", "on", "role", "kind"]) {
    const values = entry.refs.map((member) => {
      const values = schemas[member]?.properties?.[property]?.enum;
      return values?.length === 1 ? values[0] : null;
    });
    if (values.every((value) => value !== null) && new Set(values).size === values.length) {
      discriminator = { property, values: Object.fromEntries(entry.refs.map((member, index) => [member, values[index]])) };
      break;
    }
  }
  unions.push({ members: entry.refs, property: discriminator?.property ?? null, values: discriminator?.values ?? {} });
}

const specSha = createHash("sha256").update(raw).digest("hex");
const fieldsSha = createHash("sha256").update(JSON.stringify(fields)).digest("hex");

const ts = `// Generated by scripts/generate-vapi-assistant-import-inventory.mjs from ${SPEC_URL}. Do not edit by hand.
//
// Every field reachable from the reference platform's ${ROOT_SCHEMA}. The import classification
// test requires each one to have exactly one Acalys destination (docs/VAPI_IMPORT_DESTINATION_MAP.md).

export type VapiAssistantField = {
  readonly schema: string;
  readonly field: string;
  readonly required: boolean;
  readonly type: string;
  /** Schemas the field's value may be; more than one means a union. */
  readonly refs: readonly string[];
  readonly enum: readonly unknown[];
  /** The reference default, when the spec states one as a readable value. */
  readonly default?: unknown;
  /** A default the spec states only in prose; never compared. */
  readonly defaultText?: string;
};

export type VapiAssistantUnion = {
  readonly members: readonly string[];
  /** The property whose single value picks the member, or null when no property does. */
  readonly property: string | null;
  readonly values: Readonly<Record<string, unknown>>;
};

export const VAPI_ASSISTANT_INVENTORY_SPEC = ${JSON.stringify({ source: SPEC_URL, root: ROOT_SCHEMA, sha256: specSha, fieldsSha256: fieldsSha, schemas: order.length, fields: fields.length }, null, 2)} as const;

export const VAPI_ASSISTANT_FIELDS: readonly VapiAssistantField[] = ${JSON.stringify(fields, null, 2)};

export const VAPI_ASSISTANT_UNIONS: readonly VapiAssistantUnion[] = ${JSON.stringify(unions, null, 2)};
`;
await writeFile(OUTPUT, ts);
console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)} (${order.length} schemas, ${fields.length} fields, ${unions.length} unions).`);
