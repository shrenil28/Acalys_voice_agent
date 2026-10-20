import { z } from "zod";
import { RejectionPlanSchema } from "../conditions/condition.schemas.js";
import { RetryPolicySchema } from "../assistants/runtime-server.schemas.js";
import { isEmergencyNumber, isEmergencySipUri } from "../telephony/emergency-numbers.js";

export const ToolApiTypeSchema = z.enum([
  "transferCall",
  "endCall",
  "voicemail",
  "dtmf",
  "sms",
  "sipRequest",
  "handoff",
  "query",
  "apiRequest",
  "mcp",
  "slack.message.send",
  "google.sheets.row.append",
  "google.calendar.event.create",
  "google.calendar.availability.check",
  "gohighlevel.calendar.event.create",
  "gohighlevel.calendar.availability.check",
  "gohighlevel.contact.create",
  "gohighlevel.contact.get",
  "function",
]);

const NestedIdSchema = z.string().trim().min(1).max(100).optional();
const ShortString = z.string().max(512);
const Description = z.string().max(1000);

export const TransferPlanSchema = z.object({
  mode: z.enum(["blind-transfer", "warm-transfer", "warm-transfer-with-summary"]),
  sipVerb: z.enum(["refer", "dial", "bye"]),
  fallbackMessage: z.string().max(4000),
  endCallIfTransferFails: z.boolean(),
  /**
   * Warm transfer: what the Assistant tells the destination before handing the caller over.
   * Optional with no default, so every version published before it keeps its snapshot hash.
   */
  message: z.string().max(4000).optional(),
}).strict();

export const ToolDestinationInputSchema = z.object({
  id: NestedIdSchema,
  kind: z.enum(["phone", "sip"]),
  phoneNumber: z.string().max(128),
  enforceE164: z.boolean(),
  extension: z.string().max(64),
  callerId: z.string().max(128),
  sipUri: z.string().max(2048),
  messageToCustomer: z.string().max(4000),
  description: Description,
  transferPlan: TransferPlanSchema,
}).strict();

/**
 * A destination as a customer WRITES it: the stored shape, refusing emergency numbers (T7 slice 3).
 *
 * Only on the write path. Stored documents are re-parsed with the stored shape on every read, and
 * refusing there would make a Tool saved before this rule unreadable -- and so impossible for its
 * owner to open and fix. A stored one is refused when it would run (`transfer_destination_emergency`).
 */
export const ToolDestinationWriteSchema = ToolDestinationInputSchema.superRefine((destination, ctx) => {
  if (destination.kind === "phone" && isEmergencyNumber(destination.phoneNumber)) {
    ctx.addIssue({ code: "custom", path: ["phoneNumber"], message: "Acalys does not transfer callers to emergency numbers." });
  }
  if (destination.kind === "sip" && isEmergencySipUri(destination.sipUri)) {
    ctx.addIssue({ code: "custom", path: ["sipUri"], message: "Acalys does not transfer callers to emergency numbers." });
  }
});

export const MessageConditionInputSchema = z.object({
  id: NestedIdSchema,
  parameter: z.string().max(256),
  operator: z.enum(["==", "!=", ">", ">=", "<", "<="]),
  value: z.string().max(4000),
}).strict();

export const ToolMessageInputSchema = z.object({
  id: NestedIdSchema,
  trigger: z.enum(["request-start", "request-complete", "request-failed", "request-response-delayed"]),
  option: z.enum(["default", "none", "custom"]),
  variantMode: z.boolean(),
  variants: z.array(z.string().max(4000)).max(50),
  waitForSpoken: z.boolean(),
  content: z.string().max(8000),
  aiGenerated: z.boolean(),
  endCallAfterSpoken: z.boolean(),
  timingMs: z.number().int().min(0).max(3_600_000),
  conditions: z.array(MessageConditionInputSchema).max(100),
}).strict();

/**
 * One parameter builder row (Function Tool parity P4).
 *
 * `properties` (an object's children), `items` (an array's element) , `pattern` and `format` are
 * OPTIONAL with no default, like every field added to a published document: a default would change the
 * parsed snapshot, and so the hash, of every version published before the field existed. Depth,
 * size, pattern safety and which keywords fit which type are judged at publish and at resolution by
 * `parameter-schema.ts`, so storage stays a plain, bounded shape.
 */
export type SchemaPropertyInput = {
  id?: string | undefined;
  name: string;
  type: "string" | "integer" | "number" | "boolean" | "object" | "array";
  defaultValue: string;
  description: string;
  enumValues: string[];
  required: boolean;
  properties?: SchemaPropertyInput[] | undefined;
  items?: SchemaPropertyInput | undefined;
  pattern?: string | undefined;
  format?: string | undefined;
};

export const SchemaPropertyInputSchema: z.ZodType<SchemaPropertyInput> = z.lazy(() => z.object({
  id: NestedIdSchema,
  name: z.string().max(256),
  type: z.enum(["string", "integer", "number", "boolean", "object", "array"]),
  defaultValue: z.string().max(16_000),
  description: z.string().max(4000),
  enumValues: z.array(z.string().max(1000)).max(200),
  required: z.boolean(),
  properties: z.array(SchemaPropertyInputSchema).max(250).optional(),
  items: SchemaPropertyInputSchema.optional(),
  pattern: z.string().max(256).optional(),
  format: z.string().max(64).optional(),
}).strict());

export const SchemaBlockInputSchema = z.object({
  properties: z.array(SchemaPropertyInputSchema).max(250),
  locked: z.boolean(),
}).strict();

export const VoicemailConfigSchema = z.object({
  mode: z.enum(["assistant", "custom", "skip"]),
  script: z.string().max(8000),
  beepDetection: z.boolean(),
}).strict();

export const DtmfConfigSchema = z.object({ sendViaSipInfo: z.boolean() }).strict();

export const SmsConfigSchema = z.object({
  fromNumber: z.string().max(128),
  toNumber: z.string().max(128),
  messageBody: z.string().max(8000),
}).strict();

export const SipRequestConfigSchema = z.object({
  verb: z.enum(["INFO", "MESSAGE", "NOTIFY"]),
  headers: SchemaBlockInputSchema,
  bodyMode: z.enum(["raw", "schema"]),
  bodyRaw: z.string().max(32_000),
  body: SchemaBlockInputSchema,
}).strict();

export const HandoffDestinationInputSchema = z.object({
  id: NestedIdSchema,
  type: z.enum(["assistant", "dynamic", "squad"]),
  assistantName: z.string().max(256),
  assistantId: z.string().max(100),
  contextPlan: z.enum(["all", "none", "last-n", "user-assistant"]),
  description: Description,
}).strict();

export const HandoffConfigSchema = z.object({
  destinations: z.array(HandoffDestinationInputSchema).max(100),
}).strict();

export const KnowledgeBaseInputSchema = z.object({
  id: NestedIdSchema,
  name: z.string().max(120),
  description: z.string().max(999),
  model: z.string().max(160),
  fileIds: z.array(z.string().trim().min(1).max(100)).max(500),
  /**
   * Text sources in this Knowledge Base.
   *
   * Authored here beside the files, which is where a customer already picks what a Query Tool
   * can search. Each entry carries the source's id and its display name only -- the CONTENT
   * lives in the row that id names. Storing the text here as well would make "which copy is
   * authoritative after an edit" unanswerable on a config that is versioned into immutable
   * Tool snapshots.
   */
  textIds: z.array(z.string().trim().min(1).max(100)).max(500).default([]),
  /**
   * Website sources in this Knowledge Base.
   *
   * Ids only, like the other two. The URL lives on the source row, so a re-sync that follows a
   * redirect does not leave a stale address embedded in an immutable Tool snapshot.
   */
  websiteIds: z.array(z.string().trim().min(1).max(100)).max(500).default([]),
}).strict();

export const QueryConfigSchema = z.object({
  knowledgeBases: z.array(KnowledgeBaseInputSchema).max(50),
}).strict();

export const HttpHeaderInputSchema = z.object({
  id: NestedIdSchema,
  name: z.string().max(512),
  value: z.string().max(16_000),
}).strict();

export const StaticBodyFieldInputSchema = z.object({
  id: NestedIdSchema,
  key: z.string().max(256),
  type: z.enum(["String", "Number", "Boolean", "Object"]),
  value: z.string().max(32_000),
}).strict();

export const ResponseVariableInputSchema = z.object({
  id: NestedIdSchema,
  name: z.string().max(256),
  type: z.enum(["String", "Number", "Boolean", "Object"]),
  required: z.boolean(),
  description: z.string().max(4000),
}).strict();

export const ResponseAliasInputSchema = z.object({
  id: NestedIdSchema,
  /** A response path. Empty when the alias is an `expression` instead. */
  from: z.string().max(512),
  to: z.string().max(512),
  /**
   * A Liquid expression over the variables extracted from this response only, rendered strictly into
   * a string (Function Tool parity P4). Optional with no default, for the same hash reason as above.
   */
  expression: z.string().max(2000).optional(),
}).strict();

/**
 * How a Function Tool call travels (owner decision, 15 September 2026). Source-neutral names:
 * - `direct`: the model's arguments sent to the URL as they are (the behaviour every Tool had
 *   before this field existed);
 * - `tool-call-envelope`: the native Acalys tool-call envelope, with the call context this Tool
 *   is allowed to share;
 * - `compatible-tool-call-envelope`: the external-compatible tool-call envelope, for servers that
 *   already implement that widely used shape. Imported Tools map to it automatically.
 * Every protocol travels the same pinned transport, credentials, SSRF controls and idempotency.
 */
export const TOOL_CALL_PROTOCOLS = ["direct", "tool-call-envelope", "compatible-tool-call-envelope"] as const;

/**
 * The conversational context a Function Tool may share with its server, each an explicit opt-in.
 * Effective only where the organization's privacy and HIPAA policy also allows it; the call's
 * execution identity is always shared and needs no flag.
 */
export const SharedToolContextSchema = z.object({
  customer: z.boolean(),
  phoneNumber: z.boolean(),
  conversation: z.boolean(),
  variables: z.boolean(),
}).strict();

export const FunctionConfigSchema = z.object({
  /**
   * OPTIONAL with no default, deliberately: a published version is integrity-checked by hashing its
   * parsed snapshot, so a default here would add a key to every version published before this field
   * existed and break every one of them. Absent means `direct`, decided at resolution.
   */
  protocol: z.enum(TOOL_CALL_PROTOCOLS).optional(),
  /** Absent means nothing conversational is shared. Optional for the same reason as `protocol`. */
  sharedContext: SharedToolContextSchema.optional(),
  /**
   * The Runtime Server retry policy shape, so Acalys has one retry vocabulary. Absent means no
   * retries; optional with no default for the same reason as `protocol`. Only a request that never
   * reached the server, or a 429/5xx not listed as non-retryable, is retried -- and a synchronous
   * Tool's attempts and delays all fit inside its own timeout.
   */
  retryPolicy: RetryPolicySchema.optional(),
  serverUrl: z.string().max(2048),
  requestUrl: z.string().max(2048),
  httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  timeoutSec: z.number().int().min(1).max(300),
  credential: z.string().trim().min(1).max(100),
  headers: z.array(HttpHeaderInputSchema).max(100),
  staticIps: z.boolean(),
  encryptedPaths: z.array(z.string().max(1000)).max(500),
  staticBodyFields: z.array(StaticBodyFieldInputSchema).max(250),
  responseVariables: z.array(ResponseVariableInputSchema).max(250),
  aliases: z.array(ResponseAliasInputSchema).max(250),
}).strict();

export const IntegrationConfigSchema = z.object({
  mcpProtocol: z.enum(["shttp", "sse"]),
  spreadsheetId: ShortString,
  sheetRange: ShortString,
  calendarId: ShortString,
  timezone: z.string().max(120),
  useCustomerPhone: z.boolean(),
}).strict();

/** Exact editable body shape carried by the current AcalysTool frontend type. */
export const ToolDocumentSchema = z.object({
  destinations: z.array(ToolDestinationInputSchema).max(100),
  parameters: SchemaBlockInputSchema,
  voicemail: VoicemailConfigSchema,
  dtmf: DtmfConfigSchema,
  sms: SmsConfigSchema,
  sip: SipRequestConfigSchema,
  handoff: HandoffConfigSchema,
  query: QueryConfigSchema,
  fn: FunctionConfigSchema,
  integration: IntegrationConfigSchema,
  messages: z.array(ToolMessageInputSchema).min(1).max(100),
  /**
   * When a call of this Tool is refused rather than performed (P5). Optional with no default, so every
   * version published before it keeps its snapshot hash.
   */
  rejectionPlan: RejectionPlanSchema.optional(),
}).strict();

export const CreateToolSchema = z.object({
  name: z.string().trim().min(1).max(120),
  apiType: ToolApiTypeSchema,
}).strict();

export const PatchToolSchema = z.object({
  // Empty is allowed while editing a draft; publish rejects it.
  name: z.string().max(120).optional(),
  description: Description.optional(),
  destinations: z.array(ToolDestinationWriteSchema).max(100).optional(),
  async: z.boolean().optional(),
  strict: z.boolean().optional(),
  parameters: SchemaBlockInputSchema.optional(),
  voicemail: VoicemailConfigSchema.partial().strict().optional(),
  dtmf: DtmfConfigSchema.partial().strict().optional(),
  sms: SmsConfigSchema.partial().strict().optional(),
  sip: SipRequestConfigSchema.partial().strict().optional(),
  handoff: HandoffConfigSchema.partial().strict().optional(),
  query: QueryConfigSchema.partial().strict().optional(),
  fn: FunctionConfigSchema.partial().strict().optional(),
  integration: IntegrationConfigSchema.partial().strict().optional(),
  messages: z.array(ToolMessageInputSchema).min(1).max(100).optional(),
  /** Replaces the plan whole; null removes it. */
  rejectionPlan: RejectionPlanSchema.nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });

export type ToolApiType = z.infer<typeof ToolApiTypeSchema>;
export type ToolDocument = z.infer<typeof ToolDocumentSchema>;
export type CreateToolInput = z.infer<typeof CreateToolSchema>;
export type PatchToolInput = z.infer<typeof PatchToolSchema>;
export type HttpHeaderInput = z.infer<typeof HttpHeaderInputSchema>;
