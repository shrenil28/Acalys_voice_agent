import { DEFAULT_ADVANCED } from "../assistants/assistant.defaults.js";
import { CreateAssistantSchema } from "../assistants/assistant.schemas.js";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";
import { REFERENCE_PROVIDER_ALIASES } from "../model-catalog/model-registry.js";
import { EXTRACTION_MODEL_PROVIDERS } from "../structured-outputs/structured-output.schemas.js";
import {
  VAPI_ASSISTANT_FIELDS, VAPI_ASSISTANT_UNIONS, type VapiAssistantField,
} from "./vapi-assistant-fields.generated.js";
import {
  PER_MEMBER, UNRESOLVED_REFERENCE_REASON, importClassificationFor, type ImportBlocking, type ImportClassification,
} from "./vapi-import-classification.js";

/**
 * Converts a Vapi Assistant into an Acalys Assistant, once, at the edge -- never a second internal model.
 *
 * Owner decisions (14 September 2026):
 * - the preview always succeeds, with a complete field-by-field report, and never silently drops
 *   anything;
 * - an omitted field is blocking or acknowledgeable;
 * - secrets and inline credentials are never imported.
 *
 * Pure. Every field present in the source gets exactly one report entry, from the field's
 * classification in its top-level context. A value is written only through the Acalys home its
 * classification names, and an entry stays `converted` only if the builder actually wrote it -- so
 * the report cannot claim a conversion that did not happen. The built Assistant is then checked
 * against the real create schema, and every refusal becomes a blocking entry on its source path.
 */

export type ImportDisposition =
  | "converted"
  /** Nothing in the source: an Acalys value is used instead, and the report says which. */
  | "defaulted"
  | "omitted"
  | "secret_not_imported"
  | "unresolved_reference"
  | "unknown_field"
  | "invalid_value";

export type ImportReportEntry = {
  /** The source path, e.g. `voice.fallbackPlan.voices[1].voiceId`. Never a value. */
  readonly path: string;
  /** The reference schema the field belongs to; null for a field the reference does not have. */
  readonly schema: string | null;
  readonly disposition: ImportDisposition;
  /** Whether this entry refuses apply until the source is changed. */
  readonly blocking: boolean;
  /** Where the field lands (converted) or will land (omitted, designed). */
  readonly home?: string;
  readonly round?: string;
  readonly reason?: string;
  /** For a secret: where the customer creates it in Acalys. */
  readonly createIn?: string;
};

export type VapiImportContext = {
  /** The importing organization's compliance mode. The import never changes it. */
  readonly organizationComplianceMode: "off" | "hipaa";
};

export type VapiImportResult = {
  /** The Acalys create input. Meaningful only when `blockingPaths` is empty. */
  readonly assistant: Record<string, unknown>;
  readonly report: readonly ImportReportEntry[];
  readonly blockingPaths: readonly string[];
  /** Omissions apply requires the customer to acknowledge, path by path. */
  readonly acknowledgeablePaths: readonly string[];
};

/** Bounds on what one preview will walk. A paste beyond them is reported, never thrown. */
export const MAX_IMPORT_DEPTH = 24;
export const MAX_IMPORT_NODES = 20_000;

const ROOT = "CreateAssistantDTO";
const FIELDS = new Map(VAPI_ASSISTANT_FIELDS.map((entry) => [`${entry.schema}.${entry.field}`, entry]));
const UNIONS = new Map(VAPI_ASSISTANT_UNIONS.map((union) => [union.members.join(","), union]));

/** Vapi server message types and their Acalys runtime messages. */
export const SERVER_MESSAGE_MAP: Readonly<Record<string, string>> = {
  "status-update": "runtime.call.status.updated",
  "end-of-call-report": "runtime.call.ended.report",
  "conversation-update": "runtime.conversation.history.updated",
  transcript: "runtime.conversation.transcript.updated",
  "model-output": "runtime.conversation.model.output",
  "speech-update": "runtime.speech.status.updated",
  "assistant.speechStarted": "runtime.speech.assistant.started",
  "user-interrupted": "runtime.speech.user.interrupted",
  "language-change-detected": "runtime.speech.language.detected",
  "voice-input": "runtime.speech.voice.input.received",
  "tool-calls": "runtime.tool.calls.requested",
  "transfer-destination-request": "runtime.routing.transfer.destination.requested",
  "phone-call-control": "runtime.telephony.control.delegated",
  "transfer-update": "runtime.telephony.transfer.completed",
  "session.created": "runtime.session.created",
  "session.updated": "runtime.session.updated",
  "session.deleted": "runtime.session.deleted",
  "chat.created": "runtime.session.chat.created",
  "chat.deleted": "runtime.session.chat.deleted",
};

const FIRST_MESSAGE_MODES: Readonly<Record<string, string>> = {
  "assistant-speaks-first": "assistant-speaks-first",
  "assistant-speaks-first-with-model-generated-message": "assistant-speaks-first-with-model-generated-message",
  "assistant-waits-for-user": "user-speaks-first",
};

const RUBRICS: Readonly<Record<string, string>> = {
  NumericScale: "NumericScore",
  Checklist: "Checklist",
  DescriptiveScale: "Descriptive",
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  if (isObject(left) && isObject(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => deepEqual(left[key], right[key]));
  }
  return false;
}

/** Which member of a union a pasted object is: by the discriminating property, or structurally where the spec has none. */
function memberFor(refs: readonly string[], value: Json): string | null {
  if (refs.length === 1) return refs[0]!;
  const union = UNIONS.get(refs.join(","));
  if (union?.property) {
    const found = Object.entries(union.values).find(([, discriminant]) => discriminant === value[union.property!]);
    return found ? found[0] : null;
  }
  const pick = (name: string | null) => (name && refs.includes(name) ? name : null);
  if (refs.some((name) => name.startsWith("CallHook") || name === "SessionCreatedHook")) {
    const byOn: Record<string, string> = {
      "call.ending": "CallHookCallEnding",
      "assistant.speech.interrupted": "CallHookAssistantSpeechInterrupted",
      "customer.speech.interrupted": "CallHookCustomerSpeechInterrupted",
      "model.response.timeout": "CallHookModelResponseTimeout",
      "session.created": "SessionCreatedHook",
    };
    if (typeof value.on !== "string") return null;
    return pick(byOn[value.on] ?? "CallHookCustomerSpeechTimeout");
  }
  if (refs.includes("VapiSmartEndpointingPlan")) {
    const byProvider: Record<string, string> = {
      vapi: "VapiSmartEndpointingPlan", livekit: "LivekitSmartEndpointingPlan", "custom-endpointing-model": "CustomEndpointingModelSmartEndpointingPlan",
    };
    return pick(typeof value.provider === "string" ? byProvider[value.provider] ?? null : null);
  }
  if (refs.includes("SystemMessage")) {
    const byRole: Record<string, string> = {
      system: "SystemMessage", user: "UserMessage", assistant: "AssistantMessage", tool: "ToolMessage", developer: "DeveloperMessage",
    };
    return pick(typeof value.role === "string" ? byRole[value.role] ?? null : null);
  }
  if (refs.includes("NumberComparatorScorecardMetricCondition")) {
    if (typeof value.value === "boolean") return pick("BooleanComparatorScorecardMetricCondition");
    if (typeof value.value === "number") return pick("NumberComparatorScorecardMetricCondition");
    return null;
  }
  if (refs.includes("HandoffDestinationAssistant") && refs.includes("TransferDestinationAssistant")) {
    return pick("transferMode" in value || "message" in value ? "TransferDestinationAssistant" : "HandoffDestinationAssistant");
  }
  return null;
}

/** Strips index markers so `a[2].b` and `a[].b` compare as one path shape. */
const shapeOf = (path: string) => path.replace(/\[\d*\]/g, "");

/** Whether a container's members convert leaf by leaf (every implemented leaf lands under the container's home). */
function descendsUnder(field: VapiAssistantField, context: string, home: string): boolean {
  let inside = false;
  for (const member of field.refs) {
    for (const leaf of VAPI_ASSISTANT_FIELDS) {
      if (leaf.schema !== member) continue;
      const leafClassification = importClassificationFor(leaf, context);
      if (leafClassification?.status !== "implemented" || leafClassification.home === PER_MEMBER) continue;
      if (!shapeOf(leafClassification.home).startsWith(`${shapeOf(home)}.`)) return false;
      inside = true;
    }
  }
  return inside;
}

function blockingFor(rule: ImportBlocking, value: unknown, field: VapiAssistantField): boolean {
  if (rule === "always") return true;
  if (rule === "never") return false;
  return field.default === undefined || !deepEqual(value, field.default);
}

/** Writes `value` at an Acalys home, filling each `[]` with the matching index from the source path. */
function setAt(target: Json, home: string, sourcePath: string, value: unknown): void {
  const indices = [...sourcePath.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
  const slots = (home.match(/\[\]/g) ?? []).length;
  const used = indices.slice(indices.length - slots);
  let slot = 0;
  const segments = home.split(".").flatMap((part) => (part.endsWith("[]") ? [part.slice(0, -2), `#${used[slot++] ?? 0}`] : [part]));
  let current: Json | unknown[] = target;
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    const next = segments[index + 1];
    const key: string | number = segment.startsWith("#") ? Number(segment.slice(1)) : segment;
    const container = current as Record<string | number, unknown>;
    if (last) {
      container[key] = value;
      return;
    }
    if (container[key] === undefined) container[key] = next?.startsWith("#") ? [] : {};
    current = container[key] as Json | unknown[];
  });
}

/** The content of the first system message, or of the first message when none is marked system. */
function promptOf(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  const system = messages.find((message) => isObject(message) && message.role === "system") ?? messages[0];
  return isObject(system) && typeof system.content === "string" ? system.content : null;
}

export function convertVapiAssistant(source: unknown, context: VapiImportContext): VapiImportResult {
  const entries = new Map<string, ImportReportEntry>();
  const report = (entry: ImportReportEntry) => { entries.set(entry.path, entry); };
  const assistant: Json = {};
  /** Converted entries awaiting their write; only a written one stays converted. */
  const pending = new Map<string, { home: string; field: VapiAssistantField; value: unknown; context: string }>();
  let nodes = 0;

  if (!isObject(source)) {
    report({ path: "", schema: ROOT, disposition: "invalid_value", blocking: true, reason: "A Vapi Assistant is a JSON object." });
    return finish(assistant, entries);
  }

  const visit = (value: Json, schema: string, path: string, topContext: string | undefined, depth: number) => {
    if (depth > MAX_IMPORT_DEPTH) {
      report({ path, schema, disposition: "invalid_value", blocking: true, reason: `Nested deeper than ${MAX_IMPORT_DEPTH} levels.` });
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue;
      nodes += 1;
      if (nodes > MAX_IMPORT_NODES) {
        report({ path: "", schema: ROOT, disposition: "invalid_value", blocking: true, reason: `More than ${MAX_IMPORT_NODES} fields; the rest was not read.` });
        return;
      }
      const childPath = path ? `${path}.${key}` : key;
      const field = FIELDS.get(`${schema}.${key}`);
      if (!field) {
        report({ path: childPath, schema: null, disposition: "unknown_field", blocking: true, reason: `\`${key}\` is not a field of the reference \`${schema}\`; remove it.` });
        continue;
      }
      const fieldContext = topContext ?? key;
      const classification = importClassificationFor(field, fieldContext);
      if (!classification) {
        report({ path: childPath, schema, disposition: "omitted", blocking: true, reason: "This field has no classified Acalys destination." });
        continue;
      }
      handle(classification, field, child, childPath, fieldContext, depth);
    }
  };

  const descend = (field: VapiAssistantField, value: unknown, path: string, topContext: string, depth: number) => {
    const items = Array.isArray(value) ? value.map((item, index) => [item, `${path}[${index}]`] as const) : [[value, path] as const];
    for (const [item, itemPath] of items) {
      if (!isObject(item)) continue; // a primitive in a union with a schema (for example a string message) is its own value
      const member = memberFor(field.refs, item);
      if (!member) {
        report({ path: itemPath, schema: field.schema, disposition: "invalid_value", blocking: true, reason: `Not one of the shapes \`${field.field}\` accepts.` });
        continue;
      }
      visit(item, member, itemPath, topContext, depth + 1);
    }
  };

  const handle = (classification: ImportClassification, field: VapiAssistantField, value: unknown, path: string, topContext: string, depth: number) => {
    switch (classification.status) {
      case "secret":
        report({ path, schema: field.schema, disposition: "secret_not_imported", blocking: false, createIn: classification.createIn, reason: "Secrets and credentials are never imported." });
        return;
      case "implemented": {
        const objectValued = field.refs.length > 0 && (isObject(value) || (Array.isArray(value) && value.some(isObject)));
        if (classification.home === PER_MEMBER) {
          if (objectValued) descend(field, value, path, topContext, depth);
          return;
        }
        if (objectValued && descendsUnder(field, topContext, classification.home)) {
          descend(field, value, path, topContext, depth);
          return;
        }
        report({ path, schema: field.schema, disposition: "converted", blocking: false, home: classification.home });
        pending.set(path, { home: classification.home, field, value, context: topContext });
        return;
      }
      case "designed":
        report({
          path, schema: field.schema, disposition: "omitted", blocking: blockingFor(classification.blocking, value, field),
          home: classification.home, round: classification.round, reason: classification.reason,
        });
        return;
      case "excluded":
        report({
          path, schema: field.schema,
          disposition: classification.reason === UNRESOLVED_REFERENCE_REASON ? "unresolved_reference" : "omitted",
          blocking: blockingFor(classification.blocking, value, field), reason: classification.reason,
        });
        return;
    }
  };

  visit(source, ROOT, "", undefined, 0);

  const omit = (path: string, blocking: boolean, reason: string, extra: Partial<ImportReportEntry> = {}) => {
    const previous = entries.get(path);
    pending.delete(path);
    report({ path, schema: previous?.schema ?? null, disposition: "omitted", blocking, reason, ...extra });
  };
  const invalid = (path: string, blocking: boolean, reason: string) => {
    const previous = entries.get(path);
    pending.delete(path);
    report({ path, schema: previous?.schema ?? null, disposition: "invalid_value", blocking, reason, ...(previous?.home ? { home: previous.home } : {}) });
  };

  // Hooks that are exactly "end the call after N seconds of silence" are the Acalys silence timeout.
  if (Array.isArray(source.hooks)) {
    source.hooks.forEach((hook, index) => {
      if (!isObject(hook) || hook.on !== "customer.speech.timeout" || !Array.isArray(hook.do)) return;
      const endsCallOnly = hook.do.length === 1 && isObject(hook.do[0]) && hook.do[0].type === "tool"
        && isObject(hook.do[0].tool) && hook.do[0].tool.type === "endCall";
      const seconds = isObject(hook.options) ? hook.options.timeoutSeconds : undefined;
      if (!endsCallOnly || typeof seconds !== "number") return;
      const prefix = `hooks[${index}]`;
      for (const path of [...entries.keys()]) {
        if (path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`)) entries.delete(path);
      }
      report({ path: prefix, schema: "CallHookCustomerSpeechTimeout", disposition: "converted", blocking: false, home: "advanced.silenceTimeoutSeconds" });
      pending.set(prefix, { home: "advanced.silenceTimeoutSeconds", field: FIELDS.get("CallHookCustomerSpeechTimeout.options")!, value: Math.round(seconds), context: "hooks" });
    });
  }

  const written = new Set<string>();
  const write = (path: string, home: string, value: unknown) => {
    setAt(assistant, home, path, value);
    written.add(path);
  };
  const multiPlanOffset = Array.isArray(isObject(source.artifactPlan) ? source.artifactPlan.structuredOutputs : undefined)
    ? (source.artifactPlan as Json & { structuredOutputs: unknown[] }).structuredOutputs.length
    : 0;

  for (const [path, { home, field, value, context: topContext }] of pending) {
    const key = `${field.schema}.${field.field}`;
    // Provider spellings the Acalys registry spells differently (rename table).
    if (field.field === "provider" && (topContext === "model" || topContext === "transcriber" || topContext === "voice") && typeof value === "string") {
      write(path, home, REFERENCE_PROVIDER_ALIASES[topContext][value] ?? value);
      continue;
    }
    switch (key) {
      case "CreateAssistantDTO.firstMessageMode": {
        const mode = typeof value === "string" ? FIRST_MESSAGE_MODES[value] : undefined;
        if (mode) write(path, home, mode);
        else invalid(path, true, "Not a first message mode the reference accepts.");
        continue;
      }
      case "CreateAssistantDTO.backgroundSound":
        if (value === "off" || value === "office") write(path, home, value);
        else omit(path, false, "A custom background sound URL has its Acalys home in the speech pipeline round.", { home: "advanced.backgroundSoundUrl", round: "M4" });
        continue;
      case "CreateAssistantDTO.serverMessages": {
        if (!Array.isArray(value)) {
          invalid(path, true, "Expected a list of message types.");
          continue;
        }
        const mapped: string[] = [];
        value.forEach((type, index) => {
          const acalys = typeof type === "string" ? SERVER_MESSAGE_MAP[type] : undefined;
          if (acalys) mapped.push(acalys);
          else {
            report({
              path: `${path}[${index}]`, schema: field.schema, disposition: "omitted",
              // The customer's server answers a request; a call that depends on the answer cannot run without it.
              blocking: typeof type === "string" && type.endsWith("-request"),
              reason: "No Acalys runtime message corresponds to this type.",
            });
          }
        });
        write(path, home, [...new Set([...(((assistant.runtimeServer as Json | undefined)?.messages as string[] | undefined) ?? []), ...mapped])]);
        continue;
      }
      case "OpenAIModel.messages": {
        const prompt = promptOf(value);
        if (prompt === null) invalid(path, true, "The model messages carry no system prompt.");
        else {
          write(path, "model.systemPrompt", prompt);
          if (Array.isArray(value) && value.some((message) => isObject(message) && message.role !== "system")) {
            report({ path: `${path}[]`, schema: "OpenAIMessage", disposition: "omitted", blocking: true, reason: "Only the system message converts; other priming messages have no Acalys home." });
          }
        }
        continue;
      }
      case "OpenAIModel.model":
        if (typeof value === "string" && /^[^:]+:[a-z0-9-]+$/.test(value)) {
          write(path, home, value.split(":")[0]);
          omit(`${path}:region`, true, "The model id pins a region; Acalys records region as its own field, which lands with the BYOK round.", { home: "model.region", round: "M6" });
          written.add(path);
          continue;
        }
        write(path, home, value);
        continue;
      case "SummaryPlan.messages":
      case "SuccessEvaluationPlan.messages": {
        const prompt = promptOf(value);
        if (prompt === null) invalid(path, false, "The plan's messages carry no prompt.");
        else write(path, home, prompt);
        continue;
      }
      case "SummaryPlan.enabled":
      case "SuccessEvaluationPlan.enabled":
        if (value === false) write(path, home, "");
        else written.add(path);
        continue;
      case "StructuredDataPlan.schema":
      case "StructuredDataPlan.enabled": {
        if (path.includes(".structuredDataMultiPlan[")) {
          if (field.field === "schema") write(path, "artifactPlan.structuredOutputs[].schema", value);
          else if (value === false) omit(path, false, "A disabled keyed plan is not imported as a structured output.");
          else written.add(path);
          continue;
        }
        if (field.field === "enabled") {
          if (value === false) write(path, home, "{}");
          else written.add(path);
        } else write(path, home, JSON.stringify(value));
        continue;
      }
      case "StructuredDataMultiPlan.key":
        write(path, home, value);
        continue;
      case "SuccessEvaluationPlan.rubric": {
        const rubric = typeof value === "string" ? RUBRICS[value] : undefined;
        if (rubric) write(path, home, rubric);
        else omit(path, false, "Acalys evaluates with a numeric score, a checklist or a descriptive rubric; this rubric has no equivalent.", { home });
        continue;
      }
      case "CreateStructuredOutputDTO.model": {
        if (!isObject(value) || !(EXTRACTION_MODEL_PROVIDERS as readonly unknown[]).includes(value.provider)) {
          invalid(path, false, `Acalys extraction runs on ${EXTRACTION_MODEL_PROVIDERS.join(", ")}.`);
          continue;
        }
        const model: Json = { provider: value.provider };
        for (const name of ["model", "temperature", "maxTokens"] as const) if (value[name] !== undefined) model[name] = value[name];
        if (Array.isArray(value.messages)) {
          model.messages = value.messages.filter(isObject).map((message) => ({ role: message.role, content: typeof message.content === "string" ? message.content : null }));
        }
        write(path, home, model);
        continue;
      }
      case "CompliancePlan.hipaaEnabled":
        if (value === true && context.organizationComplianceMode !== "hipaa") {
          omit(path, true, "This Assistant requires HIPAA. HIPAA is organization-wide in Acalys; switch the organization to HIPAA mode first.", { home });
        } else written.add(path); // never written: the import does not change the organization's mode
        continue;
      case "VapiVoicemailDetectionPlan.provider":
      case "GoogleVoicemailDetectionPlan.provider":
      case "OpenAIVoicemailDetectionPlan.provider":
        // Which model the reference ran is its implementation detail; Acalys runs its own detector.
        write(path, home, "runtime");
        continue;
      case "TwilioVoicemailDetectionPlan.provider":
        write(path, home, "carrier");
        continue;
      case "TwilioVoicemailDetectionPlan.enabled":
        written.add(path); // decided below, with the whole plan in view
        continue;
      case "BackoffPlan.baseDelaySeconds":
        if (typeof value === "number" && value < 1) invalid(path, true, "Acalys retries after at least 1 second.");
        else write(path, home, value);
        continue;
      case "SessionCreatedHook.on":
      case "SessionCreatedHook.do":
      case "ToolCallHookAction.type":
      case "ToolCallHookAction.tool":
        if (key === "SessionCreatedHook.on") {
          const messages = ((assistant.runtimeServer as Json | undefined)?.messages as string[] | undefined) ?? [];
          write(path, "runtimeServer.messages", [...new Set([...messages, "runtime.session.created"])]);
        } else written.add(path);
        continue;
      default: {
        if (path.includes(".structuredDataMultiPlan[")) {
          written.add(path); // the keyed plan's own fields were placed above
          continue;
        }
        write(path, home, value);
      }
    }
  }

  // Keyed structured data plans follow the Assistant's own inline outputs rather than overwriting them.
  placeMultiPlans(source, assistant, multiPlanOffset);

  // A converted hook or subscription that needs the customer's server cannot run without one.
  if (!isObject(assistant.runtimeServer) || typeof (assistant.runtimeServer as Json).url !== "string") {
    for (const entry of entries.values()) {
      if (entry.disposition === "converted" && entry.home === "runtimeServer.messages" && entry.path.startsWith("hooks")) {
        report({ ...entry, disposition: "omitted", blocking: true, reason: "This hook becomes a Runtime Server message, and the Assistant has no server URL to receive it." });
      }
    }
  }

  // A server that authenticated with headers cannot be reached without them: the secret is not imported, so it blocks.
  if (isObject(source.server) && typeof source.server.url === "string" && source.server.headers !== undefined) {
    const entry = entries.get("server.headers");
    if (entry) report({ ...entry, blocking: true, reason: "The server authenticated with these headers, which are never imported. Attach an Acalys credential to the Runtime Server instead." });
  }

  settleVoicemailDetection(source, assistant, entries, report);
  settleVoicemailAudio(source, assistant, entries, report);
  applyImportDefaults(source, assistant, report);
  fillRequired(assistant);

  // A converted entry the builder did not write is not a conversion.
  for (const [path] of pending) {
    if (!written.has(path) && entries.get(path)?.disposition === "converted") {
      omit(path, true, "This field was classified as converted but the converter did not write it.");
    }
  }

  // The real create schema has the last word; each refusal lands on the source paths behind it.
  const parsed = CreateAssistantSchema.safeParse(assistant);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const homePath = issue.path.map((part) => (typeof part === "number" ? "[]" : String(part))).join(".").replace(/\.\[\]/g, "[]");
      const sources = [...entries.values()].filter((entry) => entry.disposition === "converted" && entry.home && shapeOf(homePath).startsWith(shapeOf(entry.home)));
      if (sources.length === 0) {
        report({ path: homePath, schema: null, disposition: "invalid_value", blocking: true, home: homePath, reason: issue.message });
        continue;
      }
      for (const entry of sources) report({ ...entry, disposition: "invalid_value", blocking: true, reason: issue.message });
    }
  }

  return finish(assistant, entries);
}

/**
 * A disabled carrier plan is simply "off". An enabled one names carrier answering-machine
 * detection, which no Acalys transport offers, so it converts faithfully but blocks: the
 * Assistant could not be published with it.
 */
function settleVoicemailDetection(
  source: Json,
  assistant: Json,
  entries: Map<string, ImportReportEntry>,
  report: (entry: ImportReportEntry) => void,
): void {
  const plan = source.voicemailDetection;
  if (!isObject(plan) || plan.provider !== "twilio") return;
  const entry = entries.get("voicemailDetection.provider");
  if (plan.enabled === false) {
    const advanced = (assistant.advanced ??= {}) as Json;
    advanced.voicemailDetection = "off";
    return;
  }
  if (entry) {
    report({
      ...entry,
      blocking: true,
      reason: "Carrier answering-machine detection is not available on Acalys transports. Use the vapi, google or openai provider, which become the Acalys runtime detector.",
    });
  }
}

/**
 * A `voicemailMessage` that is nothing but a URL is a recording, not words to speak: reading
 * "https colon slash slash" onto somebody's voicemail is never what was meant. It becomes the
 * prerecorded `voicemailAudio`, and the spoken message is left empty. A URL the runtime could
 * never fetch (plain HTTP, a private or credentialed address) blocks rather than importing as
 * either a recording that cannot play or a URL read aloud.
 */
function settleVoicemailAudio(
  source: Json,
  assistant: Json,
  entries: Map<string, ImportReportEntry>,
  report: (entry: ImportReportEntry) => void,
): void {
  const message = typeof source.voicemailMessage === "string" ? source.voicemailMessage.trim() : "";
  if (!/^https?:\/\/\S+$/i.test(message)) return;
  const entry = entries.get("voicemailMessage");
  if (!entry) return;
  const advanced = (assistant.advanced ??= {}) as Json;
  if (!isPublicHttpsUrl(message)) {
    report({
      ...entry,
      disposition: "invalid_value",
      blocking: true,
      home: "advanced.voicemailAudio.url",
      reason: "This voicemail message is an audio URL, and prerecorded voicemail audio must be at a public https:// address.",
    });
    return;
  }
  advanced.voicemailAudio = { url: message };
  advanced.voicemailMessage = "";
  report({
    ...entry,
    home: "advanced.voicemailAudio.url",
    reason: "An audio URL becomes prerecorded voicemail audio, which the runtime fetches, checks and plays when it detects a mailbox.",
  });
}

/** Keyed structured data plans become inline structured outputs after the Assistant's own. */
function placeMultiPlans(source: Json, assistant: Json, offset: number): void {
  const plans = isObject(source.analysisPlan) && Array.isArray(source.analysisPlan.structuredDataMultiPlan)
    ? source.analysisPlan.structuredDataMultiPlan
    : [];
  if (plans.length === 0) return;
  const artifactPlan = (assistant.artifactPlan ??= {}) as Json;
  const outputs = (artifactPlan.structuredOutputs ??= []) as unknown[];
  // Undo any positional writes the generic pass made for keyed plans, then append them in order.
  outputs.splice(offset);
  for (const plan of plans) {
    if (!isObject(plan) || typeof plan.key !== "string" || !isObject(plan.plan) || plan.plan.enabled === false) continue;
    outputs.push({ name: plan.key, schema: plan.plan.schema ?? {} });
  }
}

/**
 * What the Acalys create path would otherwise fill in, decided here instead.
 *
 * A plain create gives a new Assistant an end-call Tool, a greeting, an Acalys system prompt and a
 * default model, voice and transcriber. An imported Assistant that never had those must not
 * silently gain them, so each is either set explicitly to what the source means, or reported: a
 * substitution that changes what the call does blocks, and one that does not must be
 * acknowledged. Report paths start with `$defaults.`, because no source field exists.
 */
function applyImportDefaults(source: Json, assistant: Json, report: (entry: ImportReportEntry) => void): void {
  // Tools are converted in their own round; until then an imported Assistant carries none, not the
  // create path's end-call Tool.
  assistant.tools = [];

  if (!isObject(source.model)) {
    report({
      path: "$defaults.model", schema: null, disposition: "defaulted", blocking: true, home: "model",
      reason: "The source names no model. Acalys would substitute its own default model and prompt; choose one in the source.",
    });
  }
  if (!isObject(source.voice)) {
    report({
      path: "$defaults.voice", schema: null, disposition: "defaulted", blocking: true, home: "voice",
      reason: "The source names no voice. Acalys would substitute a default voice; choose one in the source.",
    });
  }
  if (!isObject(source.transcriber)) {
    report({
      path: "$defaults.transcriber", schema: null, disposition: "defaulted", blocking: false, home: "transcriber",
      reason: "The source names no transcriber; Acalys uses Deepgram nova-3 (en-US).",
    });
  }

  const model = (assistant.model ??= {}) as Json;
  if (source.firstMessage === undefined) {
    model.firstMessage = "";
    if (source.firstMessageMode === undefined) {
      // With no opening line the reference Assistant waits for the caller and answers with the model.
      model.firstMessageMode = "user-speaks-first";
      report({
        path: "$defaults.model.firstMessageMode", schema: null, disposition: "defaulted", blocking: false, home: "model.firstMessageMode",
        reason: "The source has no opening line, so the Assistant waits for the caller to speak first, as the reference does.",
      });
    }
  }
  if (typeof model.systemPrompt !== "string") {
    model.systemPrompt = "";
    report({
      path: "$defaults.model.systemPrompt", schema: null, disposition: "defaulted", blocking: false, home: "model.systemPrompt",
      reason: "The source has no system prompt; the Assistant is imported with an empty one, not the Acalys default.",
    });
  }
  if (!isObject(source.analysisPlan)) {
    report({
      path: "$defaults.analysis", schema: null, disposition: "defaulted", blocking: false, home: "analysis",
      reason: "The source has no analysis plan; the Acalys post-call summary and success evaluation defaults apply.",
    });
  }
}

/** Fields the Acalys create shape requires once a section exists, taken from what the source already said. */
function fillRequired(assistant: Json): void {
  const voice = assistant.voice as Json | undefined;
  if (isObject(voice)) {
    if (typeof voice.voiceId === "string" && voice.name === undefined) voice.name = voice.voiceId;
    const fallback = voice.fallbackPlan as Json | undefined;
    if (isObject(fallback) && Array.isArray(fallback.voices)) {
      for (const entry of fallback.voices) {
        if (isObject(entry) && typeof entry.voiceId === "string" && entry.name === undefined) entry.name = entry.voiceId;
        if (isObject(entry) && typeof entry.provider === "string") entry.provider = REFERENCE_PROVIDER_ALIASES.voice[entry.provider] ?? entry.provider;
      }
    }
  }
  const advanced = assistant.advanced as Json | undefined;
  if (isObject(advanced) && isObject(advanced.transcriptPlan)) {
    advanced.transcriptPlan = { ...DEFAULT_ADVANCED.transcriptPlan, ...advanced.transcriptPlan };
  }
}

function finish(assistant: Json, entries: Map<string, ImportReportEntry>): VapiImportResult {
  const report = [...entries.values()];
  return {
    assistant,
    report,
    blockingPaths: report.filter((entry) => entry.blocking).map((entry) => entry.path),
    acknowledgeablePaths: report.filter((entry) => !entry.blocking && entry.disposition !== "converted").map((entry) => entry.path),
  };
}
