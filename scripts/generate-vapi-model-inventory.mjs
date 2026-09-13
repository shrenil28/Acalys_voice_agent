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

function render(schemas, roots, seen = renderedSchemas) {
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
  out.push(...render(schemas, unionMembers(assistant[key])));
  out.push("");
}

out.push("## Assistant speech pipeline");
out.push(...render(schemas, ["StartSpeakingPlan", "StopSpeakingPlan", "BackgroundSpeechDenoisingPlan"].filter((name) => schemas[name])));
out.push("");

const credentialNames = Object.keys(schemas)
  .filter((name) => /^Create(.+)CredentialDTO$/.test(name))
  .filter((name) => MODEL_LAYER_CREDENTIALS.has(name.replace(/^Create|CredentialDTO$/g, "")));
out.push("## Provider credentials (model layer only)");
out.push(...render(schemas, credentialNames));
out.push("");

await writeFile(OUTPUT, `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`);
console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)} (${out.length} lines).`);
