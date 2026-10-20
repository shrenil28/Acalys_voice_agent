export type TransferMode = "blind-transfer" | "warm-transfer" | "warm-transfer-with-summary";

export type SipVerb = "refer" | "dial" | "bye";

export type TransferPlan = {
  mode: TransferMode;
  sipVerb: SipVerb;
  fallbackMessage: string;
  endCallIfTransferFails: boolean;
  /** Warm transfer: what the assistant tells the destination before handing the caller over. */
  message?: string;
};

export type DestinationKind = "phone" | "sip";

export type ToolDestination = {
  id: string;
  kind: DestinationKind;
  /** Phone destinations. */
  phoneNumber: string;
  enforceE164: boolean;
  extension: string;
  callerId: string;
  /** SIP destinations. */
  sipUri: string;
  /** Shared by both kinds. */
  messageToCustomer: string;
  description: string;
  transferPlan: TransferPlan;
};

export type MessageOption = "default" | "none" | "custom";

export type MessageTrigger =
  | "request-start"
  | "request-complete"
  | "request-failed"
  | "request-response-delayed";

export const MESSAGE_TRIGGER_LABELS: Record<MessageTrigger, string> = {
  "request-start": "Request Start",
  "request-complete": "Request Complete",
  "request-failed": "Request Failed",
  "request-response-delayed": "Request Response Delayed",
};

export type ConditionOperator = "==" | "!=" | ">" | ">=" | "<" | "<=";

export type MessageCondition = {
  id: string;
  parameter: string;
  operator: ConditionOperator;
  value: string;
};

export type ToolMessage = {
  id: string;
  trigger: MessageTrigger;
  /** request-start: which of the three options is picked. */
  option: MessageOption;
  /** request-start: swapped from the radio form to numbered variants. */
  variantMode: boolean;
  /** request-start (variant mode) and request-response-delayed. */
  variants: string[];
  /** request-start: hidden entirely while the option is "none". */
  waitForSpoken: boolean;
  /** request-complete and request-failed. */
  content: string;
  aiGenerated: boolean;
  endCallAfterSpoken: boolean;
  /** request-response-delayed: when the delayed message may be spoken. */
  timingMs: number;
  conditions: MessageCondition[];
};

export type VoicemailMode = "assistant" | "custom" | "skip";

export type VoicemailConfig = {
  mode: VoicemailMode;
  script: string;
  beepDetection: boolean;
};

export const VOICEMAIL_MODES: { value: VoicemailMode; label: string; hint: string }[] = [
  {
    value: "assistant",
    label: "Use assistant voicemail message",
    // The message lives on the Assistant, so this tool is only as runnable as the Assistant
    // behind it: a Call whose Assistant has authored none is refused before it starts, rather
    // than reaching a mailbox and recording silence.
    hint: "Speaks the Voicemail Message from the assistant's Advanced tab. Calls are refused if that assistant has none.",
  },
  {
    value: "custom",
    label: "Use custom script",
    hint: "Provide a message for the assistant to speak once it confirms a voicemail greeting.",
  },
  {
    value: "skip",
    label: "Skip speaking a voicemail",
    hint: "The assistant will silently end the call after invoking the tool.",
  },
];

export const DEFAULT_VOICEMAIL: VoicemailConfig = {
  mode: "custom",
  script: "Hi, this is {{company}}. {{message}}. Please call us back at {{phone}}.",
  beepDetection: false,
};

export type SchemaPropertyType = "string" | "integer" | "number" | "boolean" | "object" | "array";

export const SCHEMA_PROPERTY_TYPES: SchemaPropertyType[] = [
  "string",
  "integer",
  "number",
  "boolean",
  "object",
  "array",
];

export type SchemaProperty = {
  id: string;
  name: string;
  type: SchemaPropertyType;
  /** Only surfaced by request-body schemas, which allow a fixed value. */
  defaultValue: string;
  description: string;
  enumValues: string[];
  required: boolean;
  /** An object property's children. Tool parameters nest at most 5 levels; SIP headers never nest. */
  properties?: SchemaProperty[];
  /** An array property's element definition. */
  items?: SchemaProperty;
  /** Strings only: enforced on the model's argument. */
  pattern?: string;
  /** Strings only: guidance for the model, never enforced. */
  format?: string;
};

export const SCHEMA_PROPERTY_FORMATS = ["date-time", "date", "time", "email", "uri", "uuid", "hostname", "ipv4", "ipv6"] as const;

export function createSchemaProperty(): SchemaProperty {
  return {
    id: crypto.randomUUID(),
    name: "",
    type: "string",
    defaultValue: "",
    description: "",
    enumValues: [],
    required: false,
  };
}

/** A schema-builder slot: its properties plus the lock flag beside them. */
export type SchemaBlock = {
  properties: SchemaProperty[];
  locked: boolean;
};

export const EMPTY_SCHEMA: SchemaBlock = { properties: [], locked: false };

export type DtmfConfig = { sendViaSipInfo: boolean };

export const DEFAULT_DTMF: DtmfConfig = { sendViaSipInfo: false };

export type SmsConfig = {
  fromNumber: string;
  toNumber: string;
  messageBody: string;
};

export const DEFAULT_SMS: SmsConfig = { fromNumber: "", toNumber: "", messageBody: "" };

export type SipVerbRequest = "INFO" | "MESSAGE" | "NOTIFY";

export const SIP_REQUEST_VERBS: SipVerbRequest[] = ["INFO", "MESSAGE", "NOTIFY"];

export type SipRequestConfig = {
  verb: SipVerbRequest;
  headers: SchemaBlock;
  /** The body is either a raw string or a schema the model populates. */
  bodyMode: "raw" | "schema";
  bodyRaw: string;
  body: SchemaBlock;
};

export const DEFAULT_SIP_REQUEST: SipRequestConfig = {
  verb: "INFO",
  headers: EMPTY_SCHEMA,
  bodyMode: "schema",
  bodyRaw: "",
  body: EMPTY_SCHEMA,
};

export type HandoffDestinationType = "assistant" | "dynamic" | "squad";

export const HANDOFF_DESTINATION_TYPES: { value: HandoffDestinationType; label: string }[] = [
  { value: "assistant", label: "Assistant" },
  { value: "dynamic", label: "Dynamic" },
  { value: "squad", label: "Squad" },
];

export type ContextPlan = "all" | "none" | "last-n" | "user-assistant";

export const CONTEXT_PLANS: { value: ContextPlan; label: string }[] = [
  { value: "all", label: "All Messages" },
  { value: "none", label: "No Messages" },
  { value: "last-n", label: "Last N Messages" },
  { value: "user-assistant", label: "User & Assistant Messages" },
];

export type HandoffDestination = {
  id: string;
  type: HandoffDestinationType;
  assistantName: string;
  assistantId: string;
  contextPlan: ContextPlan;
  description: string;
};

export function createHandoffDestination(): HandoffDestination {
  return {
    id: crypto.randomUUID(),
    type: "assistant",
    assistantName: "",
    assistantId: "",
    contextPlan: "all",
    description: "",
  };
}

export type HandoffConfig = { destinations: HandoffDestination[] };

export const DEFAULT_HANDOFF: HandoffConfig = { destinations: [] };

export const KNOWLEDGE_BASE_MODELS = [
  "Gemini 2.5 Flash",
  "Gemini 2.5 Pro",
  "Gemini 2.0 Flash",
];

export type KnowledgeBase = {
  id: string;
  name: string;
  description: string;
  model: string;
  fileIds: string[];
};

export function createKnowledgeBase(): KnowledgeBase {
  return {
    id: crypto.randomUUID(),
    name: "new_knowledge_base",
    description: "",
    model: KNOWLEDGE_BASE_MODELS[0],
    fileIds: [],
  };
}

export type QueryConfig = { knowledgeBases: KnowledgeBase[] };

export const DEFAULT_QUERY: QueryConfig = { knowledgeBases: [] };

export type HttpHeader = { id: string; name: string; value: string };

export type StaticBodyFieldType = "String" | "Number" | "Boolean" | "Object";

export const STATIC_BODY_FIELD_TYPES: StaticBodyFieldType[] = [
  "String",
  "Number",
  "Boolean",
  "Object",
];

export type StaticBodyField = {
  id: string;
  key: string;
  type: StaticBodyFieldType;
  value: string;
};

export type ResponseVariable = {
  id: string;
  name: string;
  type: StaticBodyFieldType;
  required: boolean;
  description: string;
};

/** A path alias copies `from`; an expression alias (with `from` empty) renders Liquid over this response's variables. */
export type ResponseAlias = { id: string; from: string; to: string; expression?: string };

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** How a Function Tool's call travels to its server. Absent means direct. */
export type ToolCallProtocol = "direct" | "tool-call-envelope" | "compatible-tool-call-envelope";

export const TOOL_CALL_PROTOCOL_OPTIONS: { value: ToolCallProtocol; label: string }[] = [
  { value: "direct", label: "Direct (send arguments as the request)" },
  { value: "tool-call-envelope", label: "Tool-call envelope" },
  { value: "compatible-tool-call-envelope", label: "Compatible tool-call envelope" },
];

/** Conversational context an envelope may share, each an explicit opt-in. Absent means none. */
export type SharedToolContext = { customer: boolean; phoneNumber: boolean; conversation: boolean; variables: boolean };

export const NO_SHARED_CONTEXT: SharedToolContext = { customer: false, phoneNumber: false, conversation: false, variables: false };

export type FunctionConfig = {
  serverUrl: string;
  /** apiRequest only: the endpoint and verb it calls. */
  requestUrl: string;
  httpMethod: string;
  /** Server request timeout: at most 60 seconds, or 300 for an async Tool. */
  timeoutSec: number;
  credential: string;
  headers: HttpHeader[];
  staticIps: boolean;
  encryptedPaths: string[];
  staticBodyFields: StaticBodyField[];
  responseVariables: ResponseVariable[];
  aliases: ResponseAlias[];
  protocol?: ToolCallProtocol;
  sharedContext?: SharedToolContext;
  /** Retries for this Tool's request. Absent means no retries. */
  retryPolicy?: ToolRetryPolicy;
};

/**
 * The Runtime Server retry policy shape. Only a request that never reached the server, or a 429/5xx
 * not listed as non-retryable, is retried; a synchronous Tool's attempts all fit inside its timeout.
 */
export type ToolRetryPolicy = {
  strategy: "fixed" | "exponential";
  maxRetries: number;
  baseDelaySeconds: number;
  maxDelaySeconds: number;
  nonRetryableStatusCodes: number[];
};

/** What turning retries on starts from: a couple of short, fixed retries. */
export const DEFAULT_TOOL_RETRY_POLICY: ToolRetryPolicy = {
  strategy: "fixed",
  maxRetries: 2,
  baseDelaySeconds: 1,
  maxDelaySeconds: 10,
  nonRetryableStatusCodes: [],
};

export const DEFAULT_FUNCTION: FunctionConfig = {
  serverUrl: "",
  requestUrl: "",
  httpMethod: "GET",
  timeoutSec: 20,
  credential: "none",
  headers: [],
  staticIps: false,
  encryptedPaths: [],
  staticBodyFields: [],
  responseVariables: [],
  aliases: [],
};

export function createHttpHeader(): HttpHeader {
  return { id: crypto.randomUUID(), name: "", value: "" };
}

export function createStaticBodyField(): StaticBodyField {
  return { id: crypto.randomUUID(), key: "", type: "String", value: "" };
}

export function createResponseVariable(): ResponseVariable {
  return {
    id: crypto.randomUUID(),
    name: "",
    type: "String",
    required: false,
    description: "",
  };
}

export function createResponseAlias(): ResponseAlias {
  return { id: crypto.randomUUID(), from: "", to: "" };
}

export type McpProtocol = "shttp" | "sse";

export const MCP_PROTOCOLS: { value: McpProtocol; label: string; hint: string }[] = [
  {
    value: "shttp",
    label: "Streamable HTTP (SHTTP)",
    hint: "Uses HTTP-based streaming for communication",
  },
  { value: "sse", label: "Server-Sent Events (SSE)", hint: "Uses event-driven communication" },
];

/** Settings for the integration tool types that only need a field or two. */
export type IntegrationConfig = {
  mcpProtocol: McpProtocol;
  spreadsheetId: string;
  sheetRange: string;
  calendarId: string;
  timezone: string;
  /** GoHighLevel contact actions: reuse the caller's number. */
  useCustomerPhone: boolean;
};

export const DEFAULT_INTEGRATION: IntegrationConfig = {
  mcpProtocol: "shttp",
  spreadsheetId: "",
  sheetRange: "",
  calendarId: "",
  timezone: "",
  useCustomerPhone: false,
};

export type AcalysTool = {
  id: string;
  /** The user-facing name, e.g. `transfer_call_tool`. */
  name: string;
  /** The API type shown under the name, e.g. `transferCall`, `gohighlevel.contact.get`. */
  apiType: string;
  version: string;
  /** Unpublished edits flip the header from Published to Publish. */
  draft: boolean;
  description: string;
  destinations: ToolDestination[];
  /** Shared by the tool types that expose an execution form. */
  async: boolean;
  strict: boolean;
  parameters: SchemaBlock;
  /** Each of these only matters for its own tool type. */
  voicemail: VoicemailConfig;
  dtmf: DtmfConfig;
  sms: SmsConfig;
  sip: SipRequestConfig;
  handoff: HandoffConfig;
  query: QueryConfig;
  fn: FunctionConfig;
  integration: IntegrationConfig;
  messages: ToolMessage[];
  /**
   * When a call of this Tool is refused rather than performed. Absent means it never is; an update sends
   * null to remove one, because an undefined field never reaches the server.
   */
  rejectionPlan?: RejectionPlan | null;
  createdAt: string;
};

/**
 * Which message a regex tests: any, the first or the most recent, or one by index within its role --
 * 0 is the first, -1 the most recent.
 */
export type ConditionPosition = "any" | "first" | "last" | number;

/** The canonical runtime condition, shared with Squad handoffs. */
export type RuntimeCondition =
  | { kind: "regex"; pattern: string; role: "any" | "user" | "assistant" | "system"; position: ConditionPosition; negate: boolean }
  | { kind: "template"; expression: string; negate: boolean }
  | { kind: "group"; operator: "and" | "or"; conditions: RuntimeCondition[]; negate: boolean };

export type RejectionPlan = {
  mode: "never" | "on-condition";
  conditions: RuntimeCondition[];
  operator: "and" | "or";
  message: string;
};

export const MAX_CONDITION_DEPTH = 4;
export const MAX_CONDITIONS_PER_GROUP = 20;
export const MAX_CONDITION_MESSAGE_POSITION = 200;

export const TRANSFER_MODES: { value: TransferMode; label: string; hint: string }[] = [
  {
    value: "blind-transfer",
    label: "Blind Transfer",
    hint: "The assistant hands the caller to the destination as soon as it answers.",
  },
  {
    value: "warm-transfer",
    label: "Warm Transfer",
    hint: "The caller holds while the assistant tells the destination your message, then the caller is handed over. Needs DIAL.",
  },
  {
    value: "warm-transfer-with-summary",
    label: "Warm Transfer with Summary",
    hint: "The caller holds while the assistant summarises the call to the destination, then hands the caller over. Needs DIAL.",
  },
];

export const SIP_VERBS: { value: SipVerb; label: string }[] = [
  { value: "refer", label: "REFER — hand the call to the destination (default)" },
  { value: "dial", label: "DIAL — bridge a new leg to the destination" },
];

/** Kept only so a Tool saved with it still shows what it holds; it cannot be chosen. */
export const UNAVAILABLE_SIP_VERB = { value: "bye" as const, label: "BYE — not available" };

export const CONDITION_OPERATORS: { value: ConditionOperator; label: string }[] = [
  { value: "==", label: "Equal (==)" },
  { value: "!=", label: "Not Equal (!=)" },
  { value: ">", label: "Greater Than (>)" },
  { value: ">=", label: "Greater or Equal (>=)" },
  { value: "<", label: "Less Than (<)" },
  { value: "<=", label: "Less or Equal (<=)" },
];

export function createDestination(kind: DestinationKind): ToolDestination {
  return {
    id: crypto.randomUUID(),
    kind,
    phoneNumber: "",
    enforceE164: true,
    extension: "",
    callerId: "",
    sipUri: "",
    messageToCustomer: "",
    description: "",
    transferPlan: {
      mode: "blind-transfer",
      sipVerb: "refer",
      fallbackMessage: "",
      endCallIfTransferFails: true,
      message: "",
    },
  };
}

export function createMessage(trigger: MessageTrigger): ToolMessage {
  return {
    id: crypto.randomUUID(),
    trigger,
    option: "default",
    variantMode: false,
    // A delayed message starts with a single variant; the rest add on demand.
    variants: trigger === "request-response-delayed" ? [""] : [],
    waitForSpoken: false,
    content: "",
    aiGenerated: false,
    endCallAfterSpoken: false,
    timingMs: 1000,
    conditions: [],
  };
}
