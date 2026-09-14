import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CreateAssistantSchema } from "../../src/modules/assistants/assistant.schemas.js";
import { AssistantVersionSnapshotSchema } from "../../src/modules/assistants/assistant-version.schemas.js";
import {
  EXPLICIT_IMPORT_KEYS, IMPORT_CONTEXT_OVERRIDES, IMPORT_ROUNDS, IMPORT_SCHEMA_RULES, PER_MEMBER, SECRET_FIELD_NAMES,
  importClassificationFor, type ImportClassification,
} from "../../src/modules/assistant-import/vapi-import-classification.js";
import {
  VAPI_ASSISTANT_FIELDS, VAPI_ASSISTANT_INVENTORY_SPEC, type VapiAssistantField,
} from "../../src/modules/assistant-import/vapi-assistant-fields.generated.js";
import { UpdateComplianceModeSchema } from "../../src/modules/structured-outputs/compliance-policy.service.js";

/*
 * The Vapi import covers the whole Assistant, and every field a Vapi Assistant can carry has exactly
 * one Acalys destination (owner decisions, 14 September 2026). A field nobody has classified fails
 * here -- including every field a newer reference spec adds -- and so does a home that does not exist.
 */

const ROOT = "CreateAssistantDTO";
const BY_SCHEMA = new Map<string, VapiAssistantField[]>();
for (const entry of VAPI_ASSISTANT_FIELDS) BY_SCHEMA.set(entry.schema, [...(BY_SCHEMA.get(entry.schema) ?? []), entry]);

/** Every schema reachable from one top-level Assistant field. */
function reachableFrom(topField: VapiAssistantField): Set<string> {
  const seen = new Set<string>();
  const queue = [...topField.refs];
  while (queue.length > 0) {
    const schema = queue.shift()!;
    if (seen.has(schema) || !BY_SCHEMA.has(schema)) continue;
    seen.add(schema);
    for (const entry of BY_SCHEMA.get(schema)!) queue.push(...entry.refs);
  }
  return seen;
}

/** Every (field, context) pair the converter can meet: a field is judged under each top-level field that reaches it. */
const JUDGED: Array<{ entry: VapiAssistantField; context: string | undefined }> = [];
for (const top of BY_SCHEMA.get(ROOT)!) {
  JUDGED.push({ entry: top, context: undefined });
  for (const schema of reachableFrom(top)) {
    for (const entry of BY_SCHEMA.get(schema)!) JUDGED.push({ entry, context: top.field });
  }
}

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

const ASSISTANT_SHAPE = (CreateAssistantSchema as unknown as { _zod: { def: { shape: Record<string, unknown> } } })._zod.def.shape;
const ROOTS: Readonly<Record<string, unknown>> = {
  ...ASSISTANT_SHAPE,
  snapshot: AssistantVersionSnapshotSchema,
  organization: UpdateComplianceModeSchema,
};

/** Whether an Acalys home such as `advanced.transcriptPlan.enabled` exists in the real schemas. */
function resolves(home: string): boolean {
  const [root, ...rest] = home.split(".");
  let current: unknown[] = ROOTS[root!] === undefined ? [] : [ROOTS[root!]];
  if (current.length === 0) return false;
  const segments = rest.flatMap((part) => (part.endsWith("[]") ? [part.slice(0, -2), "[]"] : [part]));
  for (const segment of segments) {
    current = current.flatMap((schema) => childrenOf(schema, segment));
    if (current.length === 0) return false;
  }
  return true;
}

const describeEntry = (entry: VapiAssistantField, context: string | undefined) =>
  `${context ?? "(assistant)"} > ${entry.schema}.${entry.field}`;

describe("Vapi import classification", () => {
  it("walks the generated inventory: 1,780 fields reachable from CreateAssistantDTO, digest intact", () => {
    expect(VAPI_ASSISTANT_FIELDS.length).toBe(VAPI_ASSISTANT_INVENTORY_SPEC.fields);
    // A reachable schema with no properties carries no field, so it is counted by the generator but
    // has no row here.
    const schemasWithFields = new Set(VAPI_ASSISTANT_FIELDS.map((entry) => entry.schema)).size;
    expect(schemasWithFields).toBeLessThanOrEqual(VAPI_ASSISTANT_INVENTORY_SPEC.schemas);
    expect(schemasWithFields).toBeGreaterThan(300);
    expect(createHash("sha256").update(JSON.stringify(VAPI_ASSISTANT_FIELDS)).digest("hex")).toBe(VAPI_ASSISTANT_INVENTORY_SPEC.fieldsSha256);
    expect(VAPI_ASSISTANT_FIELDS.length).toBeGreaterThan(1_700);
  });

  it("classifies every field under every top-level field that reaches it", () => {
    const unclassified = JUDGED
      .filter(({ entry, context }) => importClassificationFor(entry, context) === null)
      .map(({ entry, context }) => describeEntry(entry, context));
    expect([...new Set(unclassified)]).toEqual([]);
  });

  it("gives every implemented home a real Acalys field", () => {
    const unresolved = new Set<string>();
    for (const { entry, context } of JUDGED) {
      const classification = importClassificationFor(entry, context);
      if (classification?.status !== "implemented" || classification.home === PER_MEMBER) continue;
      if (!resolves(classification.home)) unresolved.add(`${describeEntry(entry, context)} -> ${classification.home}`);
    }
    expect([...unresolved]).toEqual([]);
  });

  it("uses the per-member marker only on fields whose value is an object with classified members", () => {
    const misuse = new Set<string>();
    for (const { entry, context } of JUDGED) {
      const classification = importClassificationFor(entry, context);
      if (classification?.status !== "implemented" || classification.home !== PER_MEMBER) continue;
      if (entry.schema === "JsonSchema") continue; // carried verbatim inside its owner, by design
      if (entry.refs.length === 0) misuse.add(describeEntry(entry, context));
    }
    expect([...misuse]).toEqual([]);
  });

  it("names a known round and a blocking rule for every designed field, and a reason for every exclusion", () => {
    const rounds = new Set<string>(IMPORT_ROUNDS);
    const problems = new Set<string>();
    for (const { entry, context } of JUDGED) {
      const classification = importClassificationFor(entry, context) as ImportClassification;
      if (classification.status === "designed") {
        if (!rounds.has(classification.round)) problems.add(`${describeEntry(entry, context)}: round ${classification.round}`);
        if (!classification.reason.trim()) problems.add(`${describeEntry(entry, context)}: no reason`);
      }
      if (classification.status === "excluded" && !classification.reason.trim()) problems.add(`${describeEntry(entry, context)}: no reason`);
    }
    expect([...problems]).toEqual([]);
  });

  it("never imports a secret or a credential, wherever it appears", () => {
    const leaked = new Set<string>();
    for (const { entry, context } of JUDGED) {
      const classification = importClassificationFor(entry, context)!;
      const credentialShape = /^Create\w+CredentialDTO$/.test(entry.schema);
      if ((SECRET_FIELD_NAMES.has(entry.field) || credentialShape) && classification.status !== "secret") {
        leaked.add(describeEntry(entry, context));
      }
    }
    expect([...leaked]).toEqual([]);
    // Not vacuous: the inventory really carries secrets and inline credentials.
    expect(JUDGED.some(({ entry }) => entry.field === "apiKey")).toBe(true);
    expect(importClassificationFor({ schema: ROOT, field: "credentials" })).toMatchObject({ status: "secret" });
    expect(importClassificationFor({ schema: "Server", field: "headers" }, "server")).toMatchObject({ status: "secret" });
  });

  it("keeps every explicit key, rule schema and context override pointing at a real inventory field", () => {
    const fieldKeys = new Set(VAPI_ASSISTANT_FIELDS.map((entry) => `${entry.schema}.${entry.field}`));
    expect(EXPLICIT_IMPORT_KEYS.filter((key) => !fieldKeys.has(key))).toEqual([]);
    expect(IMPORT_SCHEMA_RULES.flatMap((rule) => rule.schemas).filter((schema) => !BY_SCHEMA.has(schema))).toEqual([]);
    const topFields = new Set(BY_SCHEMA.get(ROOT)!.map((entry) => entry.field));
    for (const [context, overrides] of Object.entries(IMPORT_CONTEXT_OVERRIDES)) {
      expect(topFields.has(context), context).toBe(true);
      expect(Object.keys(overrides).filter((key) => !fieldKeys.has(key))).toEqual([]);
    }
  });

  it("applies a context override only under its own top-level field", () => {
    expect(importClassificationFor({ schema: "Server", field: "url" }, "server")).toEqual({ status: "implemented", home: "runtimeServer.url" });
    // The same shape under a custom voice keeps its model-layer classification.
    expect(importClassificationFor({ schema: "Server", field: "url" }, "voice")).toMatchObject({ status: "designed", round: "M7f" });
  });

  it("records the owner's destination decisions", () => {
    // Workflows and code-execution Tools are excluded, and both block.
    expect(importClassificationFor({ schema: "ConversationNode", field: "prompt" }, "model")).toMatchObject({ status: "excluded", blocking: "always" });
    expect(importClassificationFor({ schema: "CreateCodeToolDTO", field: "code" }, "model")).toMatchObject({ status: "excluded", blocking: "always" });
    // Inline Tools become reusable Tools; handoffs become a Squad.
    expect(importClassificationFor({ schema: "CreateApiRequestToolDTO", field: "url" }, "model")).toMatchObject({ status: "designed", round: "I3" });
    expect(importClassificationFor({ schema: "HandoffDestinationAssistant", field: "assistantName" }, "model")).toMatchObject({ status: "designed", round: "I3" });
    // Hooks fold into existing homes; there is no automations surface.
    expect(importClassificationFor({ schema: "CallHookCustomerSpeechTimeout", field: "do" }, "hooks")).toMatchObject({ status: "designed", home: "speech.idlePrompts[].message" });
    // Post-call is acknowledgeable; custom storage is data residency and blocks.
    expect(importClassificationFor({ schema: "ArtifactPlan", field: "scorecards" }, "artifactPlan")).toMatchObject({ blocking: "never" });
    expect(importClassificationFor({ schema: "ArtifactPlan", field: "recordingUseCustomStorageEnabled" }, "artifactPlan")).toMatchObject({ blocking: "when-set" });
  });
});
