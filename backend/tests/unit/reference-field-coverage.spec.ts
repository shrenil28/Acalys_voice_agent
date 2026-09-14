import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AssistantVersionSnapshotSchema } from "../../src/modules/assistants/assistant-version.schemas.js";
import { ModelConfigSchema, TranscriberConfigSchema, VoiceConfigSchema } from "../../src/modules/assistants/assistant.schemas.js";
import { CreateCredentialSchema } from "../../src/modules/credentials/credential.schemas.js";
import {
  COVERAGE_ROUNDS, CREDENTIAL_SCHEMAS_IMPLEMENTED, EXPLICIT_COVERAGE_KEYS, FIELD_LEVEL_SCHEMAS, SCHEMA_RULES, coverageFor,
} from "../../src/modules/model-catalog/reference-field-coverage.js";
import { REFERENCE_FIELDS, REFERENCE_FIELDS_SPEC } from "../../src/modules/model-catalog/reference-fields.generated.js";

/*
 * Configuration design rule 1: every reference inventory field has exactly one home in the Acalys
 * shape -- implemented at a path, deferred to a named round, or excluded with a reason. A field
 * nobody has classified fails here, including every field a newer reference spec adds.
 */

const INVENTORY = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "MODEL_LAYER_VAPI_INVENTORY.md");

/** The children a Zod (v4) schema has under one path segment, looking through wrappers and unions. */
function childrenOf(schema: unknown, segment: string): unknown[] {
  const def = (schema as { _zod?: { def?: Record<string, any> } })?._zod?.def;
  if (!def) return [];
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "catch":
      return childrenOf(def.innerType, segment);
    case "pipe":
      return [...childrenOf(def.in, segment), ...childrenOf(def.out, segment)];
    case "union":
      return (def.options as unknown[]).flatMap((option) => childrenOf(option, segment));
    case "object":
      return Object.hasOwn(def.shape, segment) ? [def.shape[segment]] : [];
    case "array":
      return segment === "[]" ? [def.element] : [];
    default:
      return [];
  }
}

const ROOTS: Readonly<Record<string, unknown>> = {
  model: ModelConfigSchema,
  transcriber: TranscriberConfigSchema,
  voice: VoiceConfigSchema,
  credential: CreateCredentialSchema,
  snapshot: AssistantVersionSnapshotSchema,
};

/** Whether a home such as `voice.fallbackPlan.voices[].cachingEnabled` exists in the real schemas. */
function resolves(home: string): boolean {
  const [root, ...rest] = home.split(".");
  let current: unknown[] = ROOTS[root!] === undefined ? [] : [ROOTS[root!]];
  const segments = rest.flatMap((part) => (part.endsWith("[]") ? [part.slice(0, -2), "[]"] : [part]));
  for (const segment of segments) {
    current = current.flatMap((schema) => childrenOf(schema, segment));
    if (current.length === 0) return false;
  }
  return current.length > 0;
}

describe("reference field coverage", () => {
  it("classifies every inventory field", () => {
    const unclassified = REFERENCE_FIELDS
      .filter((entry) => coverageFor(entry) === null)
      .map((entry) => `${entry.section} > ${entry.schema}.${entry.field}`);
    expect(unclassified).toEqual([]);
    expect(REFERENCE_FIELDS.length).toBeGreaterThan(1_000);
  });

  it("walks exactly the generated inventory: the field list digest matches the data and the Markdown", () => {
    const digest = createHash("sha256").update(JSON.stringify(REFERENCE_FIELDS)).digest("hex");
    expect(digest).toBe(REFERENCE_FIELDS_SPEC.fieldsSha256);
    expect(readFileSync(INVENTORY, "utf8")).toContain(`\`${digest}\` · ${REFERENCE_FIELDS.length} fields`);
  });

  it("gives every implemented field a home that exists in the Acalys schemas", () => {
    const missing = REFERENCE_FIELDS.flatMap((entry) => {
      const coverage = coverageFor(entry);
      return coverage?.status === "implemented" && !resolves(coverage.home) ? [`${entry.schema}.${entry.field} -> ${coverage.home}`] : [];
    });
    expect(missing).toEqual([]);
  });

  it("gives every deferral a known round and a reason, and every exclusion a reason", () => {
    for (const entry of REFERENCE_FIELDS) {
      const coverage = coverageFor(entry)!;
      if (coverage.status === "deferred") {
        expect(COVERAGE_ROUNDS, `${entry.schema}.${entry.field}`).toContain(coverage.round);
        expect(coverage.reason.length).toBeGreaterThan(10);
      }
      if (coverage.status === "excluded") expect(coverage.reason.length).toBeGreaterThan(10);
    }
  });

  it("keeps no stale mapping: every explicit key and every named schema is still in the inventory", () => {
    const fields = new Set(REFERENCE_FIELDS.map((entry) => `${entry.schema}.${entry.field}`));
    const schemas = new Set(REFERENCE_FIELDS.map((entry) => entry.schema));
    expect(EXPLICIT_COVERAGE_KEYS.filter((key) => !fields.has(key))).toEqual([]);
    const named = SCHEMA_RULES.flatMap((rule) => rule.schemas);
    expect(named.filter((schema) => !schemas.has(schema))).toEqual([]);
  });

  it("classifies each schema one way only: field by field, or by exactly one schema rule", () => {
    const named = SCHEMA_RULES.flatMap((rule) => rule.schemas);
    expect(named.length).toBe(new Set(named).size);
    expect(named.filter((schema) => FIELD_LEVEL_SCHEMAS.has(schema))).toEqual([]);
  });

  it("fails a field nobody decided on: a new field on an implemented schema, or a new schema", () => {
    expect(coverageFor({ schema: "OpenAIVoice", field: "someNewSetting" })).toBeNull();
    expect(coverageFor({ schema: "SomeFutureVoice", field: "voiceId" })).toBeNull();
    // A deferred provider schema covers its own new fields: the whole provider is deferred.
    expect(coverageFor({ schema: "CartesiaVoice", field: "someNewSetting" })).toMatchObject({ status: "deferred", round: "M7e" });
  });

  it("resolves homes honestly: a real path resolves and an invented one does not", () => {
    expect(resolves("voice.chunkPlan.formatPlan.replacements[].regex")).toBe(true);
    expect(resolves("credential.providerKey")).toBe(true);
    expect(resolves("snapshot.reusableTools")).toBe(true);
    expect(resolves("voice.chunkPlan.inventedField")).toBe(false);
    expect(resolves("model.reasoningEffort")).toBe(false);
    expect(CREDENTIAL_SCHEMAS_IMPLEMENTED.length).toBeGreaterThan(0);
  });
});
