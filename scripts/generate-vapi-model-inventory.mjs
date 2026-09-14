#!/usr/bin/env node
// Generates docs/MODEL_LAYER_VAPI_INVENTORY.md from the reference platform's published OpenAPI
// document.
//
// Why a generator rather than a hand-written list: the capability floor for the model layer is
// every field the reference platform accepts on an Assistant's model, transcriber and voice,
// plus the speech-pipeline plans and provider credentials around them -- 180+ schemas with
// ranges and enums that change release to release. A hand-copied list is stale the week it is
// written and silently incomplete from the start; this output is reproducible and diffable.
//
// Usage:
//   node scripts/generate-vapi-model-inventory.mjs                 # fetch the live spec
//   node scripts/generate-vapi-model-inventory.mjs ./api-json.json # use a saved copy
//
// No dependencies. Output is deterministic for a given spec (spec order, no timestamps other
// than the recorded retrieval date and the spec's own SHA-256).

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SPEC_URL = "https://api.vapi.ai/api-json";
const OUTPUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "MODEL_LAYER_VAPI_INVENTORY.md");

// Nested schemas worth expanding. Anything else (tool DTOs, knowledge-base DTOs, workflow
// objects) belongs to other Acalys domains and is listed by name only, never expanded.
const EXPAND = /(Plan|Config|Thinking|Speaker|Reasoner|Rule|Replacement|Locator|Fallback|Endpointing|Controls|Server|Auth)/;
const NOT_EXPANDED = /^(Create|Update)|Tool|KnowledgeBase|Workflow|Message/;

// Credential DTOs that belong to the model layer. Telephony, storage, observability and
// workflow-integration credentials are other domains.
const MODEL_LAYER_CREDENTIALS = new Set([
  "Anthropic", "AnthropicBedrock", "Anyscale", "AssemblyAI", "Azure", "AzureOpenAI", "Cartesia",
  "Cerebras", "Custom", "CustomLLM", "DeepInfra", "DeepSeek", "Deepgram", "ElevenLabs", "Gladia",
  "Google", "Groq", "Hume", "InflectionAI", "Inworld", "Lmnt", "Microsoft", "Minimax", "Mistral",
  "Neuphonic", "OpenAI", "OpenRouter", "PerplexityAI", "PlayHT", "RimeAI", "Runpod", "SmallestAI",
  "Soniox", "Speechmatics", "Tavus", "TogetherAI", "WellSaid", "XAi",
]);

const refName = (ref) => ref.split("/").at(-1);

function typeOf(prop) {
  const union = prop.oneOf ?? prop.anyOf ?? prop.allOf;
  if (union) return union.map((entry) => (entry.$ref ? refName(entry.$ref) : entry.type ?? "?")).join(" | ");
  if (prop.$ref) return refName(prop.$ref);
  if (prop.type === "array") {
    const items = prop.items ?? {};
    const inner = items.oneOf ?? items.anyOf;
    if (inner) return `array<${inner.map((entry) => (entry.$ref ? refName(entry.$ref) : entry.type ?? "?")).join(" | ")}>`;
    return `array<${items.$ref ? refName(items.$ref) : items.type ?? "?"}>`;
  }
  return prop.type ?? "?";
}

const cell = (value) => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");

function constraints(prop) {
  const out = [];
  for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]) {
    if (prop[key] !== undefined) out.push(`${key}=${prop[key]}`);
  }
  if (prop.default !== undefined) out.push(`default=${JSON.stringify(prop.default)}`);
  return out.join(", ");
}

// An enum can sit directly on the property, on array items, or inside a union member -- the last
// is how the spec expresses "one of these known values, or any string", which is exactly the
// catalogue-vs-free-text distinction the model layer has to preserve.
function enumOf(prop) {
  const members = [prop, prop.items, ...(prop.oneOf ?? []), ...(prop.anyOf ?? []), ...(prop.items?.oneOf ?? [])].filter(Boolean);
  const values = [...new Set(members.flatMap((member) => member.enum ?? []))];
  if (values.length === 0) return "";
  const openEnded = members.some((member) => member !== prop && member.type === "string" && !member.enum);
  return `(${values.length}${openEnded ? ", or any string" : ""}) ${values.map((value) => `\`${value}\``).join(", ")}`;
}

function referencedSchemas(prop) {
  return [...JSON.stringify(prop).matchAll(/#\/components\/schemas\/([A-Za-z0-9_]+)/g)].map((match) => match[1]);
}

// `seen` is shared across sections on purpose: `Server`, `BackoffPlan` and the fallback plans are
// referenced by model, transcriber and voice alike, and printing them three times would make the
// inventory look larger than the surface it describes. A schema appears once, in the first
// section that reaches it.
const renderedSchemas = new Set();

// Every row rendered below, as data. The field-coverage test walks exactly these, so a field the
// inventory lists can never be left without a classification in the Acalys shape.
const inventoryFields = [];

function render(schemas, roots, section, seen = renderedSchemas) {
  const lines = [];
  const visit = (name) => {
    if (seen.has(name) || !schemas[name]) return;
    seen.add(name);
    const schema = schemas[name];
    const required = new Set(schema.required ?? []);
    lines.push("", `### ${name}`, "");
    const properties = Object.entries(schema.properties ?? {});
    if (properties.length === 0) {
      lines.push("_No properties._");
      return;
    }
    lines.push("| Field | Required | Type | Constraints | Enum |", "| --- | --- | --- | --- | --- |");
    const nested = [];
    for (const [field, prop] of properties) {
      lines.push(`| \`${field}\` | ${required.has(field) ? "yes" : ""} | ${cell(typeOf(prop))} | ${cell(constraints(prop))} | ${cell(enumOf(prop))} |`);
      inventoryFields.push({ section, schema: name, field, required: required.has(field) });
      for (const child of referencedSchemas(prop)) {
        if (EXPAND.test(child) && !NOT_EXPANDED.test(child)) nested.push(child);
      }
    }
    for (const child of nested) visit(child);
  };
  for (const root of roots) visit(root);
  return lines;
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
const assistant = schemas?.CreateAssistantDTO?.properties;
if (!assistant?.model || !assistant?.transcriber || !assistant?.voice) {
  throw new Error("The spec no longer exposes CreateAssistantDTO.model/transcriber/voice; the generator needs updating.");
}

const unionMembers = (prop) => (prop.oneOf ?? prop.anyOf).map((entry) => refName(entry.$ref));
const providerValue = (name) => schemas[name]?.properties?.provider?.enum?.join(", ") ?? "?";

const out = [
  "# Model layer: reference-platform field inventory",
  "",
  "> **Generated. Do not edit by hand.** Regenerate with `node scripts/generate-vapi-model-inventory.mjs`.",
  ">",
  `> Source: \`${SPEC_URL}\` · OpenAPI ${spec.openapi ?? "?"} · spec SHA-256 \`${createHash("sha256").update(raw).digest("hex")}\` · ${Object.keys(schemas).length} schemas · retrieved ${new Date().toISOString().slice(0, 10)}.`,
  "",
  "This is the **capability floor** for the Acalys model layer: every field below must have exactly one",
  "home in the Acalys configuration shape (see `docs/MODEL_LAYER_LEDGER.md`, configuration design rules).",
  "It is an inventory of what customers can configure, not a design to copy.",
  "",
];

const sections = [
  ["Model providers", "model"],
  ["Transcriber providers", "transcriber"],
  ["Voice providers", "voice"],
];

out.push("## Provider index", "");
for (const [title, key] of sections) {
  const members = unionMembers(assistant[key]);
  out.push(`**${title} (${members.length}):** ${members.map((name) => `\`${providerValue(name)}\``).join(", ")}`, "");
}

for (const [title, key] of sections) {
  out.push(`## ${title}`);
  out.push(...render(schemas, unionMembers(assistant[key]), title));
  out.push("");
}

out.push("## Assistant speech pipeline");
out.push(...render(schemas, ["StartSpeakingPlan", "StopSpeakingPlan", "BackgroundSpeechDenoisingPlan"].filter((name) => schemas[name]), "Assistant speech pipeline"));
out.push("");

const credentialNames = Object.keys(schemas)
  .filter((name) => /^Create(.+)CredentialDTO$/.test(name))
  .filter((name) => MODEL_LAYER_CREDENTIALS.has(name.replace(/^Create|CredentialDTO$/g, "")));
out.push("## Provider credentials (model layer only)");
out.push(...render(schemas, credentialNames, "Provider credentials (model layer only)"));
out.push("");

// The Markdown is written at the end, once the catalogue data digest below is known.

// ---------------------------------------------------------------------------------------------
// The same lists, as data the backend model catalogue is built from.
//
// Only what a customer picks from a list: models, languages and voice ids, each with whether
// the reference schema also accepts a value outside the list. Ranges and other fields stay in
// the Markdown inventory until the round that implements them needs them as data.
// ---------------------------------------------------------------------------------------------

const TS_OUTPUT = path.join(path.dirname(OUTPUT), "..", "backend", "src", "modules", "model-catalog", "reference-catalog.generated.ts");

// Where a provider names the setting differently. AssemblyAI's model is `speechModel`; Inworld's
// language is `languageCode`. Checked in order, and every present field contributes.
const MODEL_FIELDS = ["model", "speechModel"];
const LANGUAGE_FIELDS = ["language", "languages", "languageCode", "languageCodes"];
const VOICE_FIELDS = ["voiceId"];

function valueSet(properties, fields) {
  const present = fields.map((field) => properties[field]).filter(Boolean);
  if (present.length === 0) return null;
  const values = [];
  let openEnded = false;
  for (const prop of present) {
    const members = [prop, prop.items, ...(prop.oneOf ?? []), ...(prop.anyOf ?? []), ...(prop.items?.oneOf ?? [])].filter(Boolean);
    for (const member of members) for (const value of member.enum ?? []) if (!values.includes(value)) values.push(value);
    const stringMembers = members.filter((member) => member.type === "string");
    if (stringMembers.some((member) => !member.enum)) openEnded = true;
    // A property with no enum anywhere (for example a union of `$ref`s) is free text too.
    if (!members.some((member) => member.enum)) openEnded = true;
  }
  return { values, openEnded };
}

const reference = [];
for (const [, kind] of sections) {
  for (const name of unionMembers(assistant[kind])) {
    const properties = schemas[name].properties ?? {};
    reference.push({
      kind,
      referenceProvider: providerValue(name),
      models: valueSet(properties, MODEL_FIELDS),
      languages: valueSet(properties, LANGUAGE_FIELDS),
      voiceIds: valueSet(properties, VOICE_FIELDS),
    });
  }
}

const specSha = createHash("sha256").update(raw).digest("hex");

// A digest of exactly the data emitted below, recorded in both outputs. The backend tests compare
// the catalogue against the generated file, so without this a hand edit to that file would pass
// every one of them; with it, changing the data without regenerating breaks a unit test.
const catalogSha = createHash("sha256").update(JSON.stringify(reference)).digest("hex");
out.splice(5, 0, ">", `> Catalogue data digest (\`backend/src/modules/model-catalog/reference-catalog.generated.ts\`): \`${catalogSha}\`.`);
// The field list, digested the same way: a hand edit to the generated file, or a Markdown change
// without regenerating, fails the field-coverage test instead of silently narrowing what it walks.
const fieldsSha = createHash("sha256").update(JSON.stringify(inventoryFields)).digest("hex");
out.splice(7, 0, ">", `> Field list digest (\`backend/src/modules/model-catalog/reference-fields.generated.ts\`): \`${fieldsSha}\` · ${inventoryFields.length} fields.`);
await writeFile(OUTPUT, `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`);
console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)} (${out.length} lines).`);
const ts = `// Generated by scripts/generate-vapi-model-inventory.mjs from ${SPEC_URL}. Do not edit by hand.
//
// Reference-platform lists the Acalys model catalogue is built from. Which Acalys provider each
// entry belongs to, and every place the two do not line up, is decided in model-registry.ts.

export type ReferenceValueSet = {
  readonly values: readonly string[];
  /** Whether the reference schema also accepts a value outside \`values\`. */
  readonly openEnded: boolean;
};

export type ReferenceProviderCatalog = {
  readonly kind: "model" | "transcriber" | "voice";
  readonly referenceProvider: string;
  readonly models: ReferenceValueSet | null;
  readonly languages: ReferenceValueSet | null;
  readonly voiceIds: ReferenceValueSet | null;
};

export const REFERENCE_SPEC = ${JSON.stringify({ source: SPEC_URL, sha256: specSha, catalogSha256: catalogSha }, null, 2)} as const;

export const REFERENCE_CATALOG: readonly ReferenceProviderCatalog[] = ${JSON.stringify(reference, null, 2)};
`;
await writeFile(TS_OUTPUT, ts);
console.log(`Wrote ${path.relative(process.cwd(), TS_OUTPUT)} (${reference.length} provider entries).`);

const FIELDS_OUTPUT = path.join(path.dirname(OUTPUT), "..", "backend", "src", "modules", "model-catalog", "reference-fields.generated.ts");
const fieldsTs = `// Generated by scripts/generate-vapi-model-inventory.mjs from ${SPEC_URL}. Do not edit by hand.
//
// Every field of the reference inventory (docs/MODEL_LAYER_VAPI_INVENTORY.md), in inventory order.
// The field-coverage test requires each one to have exactly one classification in
// reference-field-coverage.ts: implemented at an Acalys path, deferred to a named round, or excluded.

export type ReferenceField = {
  readonly section: string;
  readonly schema: string;
  readonly field: string;
  readonly required: boolean;
};

export const REFERENCE_FIELDS_SPEC = ${JSON.stringify({ source: SPEC_URL, sha256: specSha, fieldsSha256: fieldsSha }, null, 2)} as const;

export const REFERENCE_FIELDS: readonly ReferenceField[] = ${JSON.stringify(inventoryFields, null, 2)};
`;
await writeFile(FIELDS_OUTPUT, fieldsTs);
console.log(`Wrote ${path.relative(process.cwd(), FIELDS_OUTPUT)} (${inventoryFields.length} fields).`);
