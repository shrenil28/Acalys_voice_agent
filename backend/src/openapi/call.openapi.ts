const apiKeySecurity = [{ ApiKeyBearer: [] }];
const dashboardSecurity = [{ DashboardSession: [] }];

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});

const rateLimitResponse = errorResponse("Shared API rate limit exceeded. Retry after the server-provided interval.");

const callResponse = (schema = "Call", description = "Call") => ({
  description,
  content: { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } },
});

const publicCallListResponse = {
  description: "Calls matching the current Vapi-compatible public query surface.",
  content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Call" } } } },
};

const dashboardCallListResponse = {
  description: "Dashboard Calls page.",
  headers: {
    "X-Next-Cursor": { description: "Opaque cursor for the next page when one exists.", schema: { type: "string" } },
    "X-Has-More": { description: "Whether another page exists.", schema: { type: "string", enum: ["true", "false"] } },
    "X-Total-Count": { description: "Total rows matching filters before cursor pagination.", schema: { type: "integer", minimum: 0 } },
  },
  content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/DashboardCall" } } } },
};

const filterOptionsResponse = {
  description: "Historical filter options derived from Calls; soft-deleted referenced resources remain selectable.",
  headers: {
    "X-Next-Cursor": { description: "Opaque cursor for the next option page when one exists.", schema: { type: "string" } },
    "X-Has-More": { description: "Whether another option page exists.", schema: { type: "string", enum: ["true", "false"] } },
  },
  content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/CallFilterOption" } } } },
};

const createResponses = {
  "201": {
    description: "Created. Batch requests return an array; single/web requests return one Call. subscriptionLimits is informational; durable dispatcher leases remain authoritative for concurrency admission.",
    content: { "application/json": { schema: { oneOf: [
      { $ref: "#/components/schemas/Call" },
      { type: "array", minItems: 1, maxItems: 1000, items: { $ref: "#/components/schemas/Call" } },
    ] } } },
  },
  "401": errorResponse("Authentication missing or invalid"),
  "403": errorResponse("call:write permission/scope missing or Assistant allowlist denies the target"),
  "404": errorResponse("Saved Assistant, published version, or saved Phone Number is not accessible in the caller organization"),
  "409": errorResponse("Assistant/dependency state is not publishable/executable, or the idempotency key was reused with a different request"),
  "422": errorResponse("Request validation failed or a not-yet-enabled transient/Squad target mode was requested"),
  "429": rateLimitResponse,
};

const publicListParameters = [
  { in: "query", name: "id", schema: { type: "string" } },
  { in: "query", name: "assistantId", schema: { type: "string" } },
  { in: "query", name: "phoneNumberId", schema: { type: "string" } },
  { in: "query", name: "limit", schema: { type: "integer", minimum: 0, maximum: 1000, default: 100 } },
  { in: "query", name: "createdAtGt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtGe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtLt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtLe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "updatedAtGt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "updatedAtGe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "updatedAtLt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "updatedAtLe", schema: { type: "string", format: "date-time" } },
];

const csvParameter = (name: string, description: string, itemSchema: Record<string, unknown> = { type: "string" }) => ({
  in: "query",
  name,
  description: `${description} Accepts a comma-separated value or repeated query parameters.`,
  schema: { type: "array", maxItems: 100, items: itemSchema },
  style: "form",
  explode: true,
});

const dashboardListParameters = [
  { in: "query", name: "id", schema: { type: "string" } },
  csvParameter("assistantIds", "Filter by Assistant IDs."),
  csvParameter("phoneNumberIds", "Filter by saved Phone Number IDs."),
  csvParameter("statuses", "Filter by persisted Call statuses.", { type: "string", enum: ["scheduled", "queued", "ringing", "in-progress", "forwarding", "ended"] }),
  csvParameter("types", "Filter by persisted Call types.", { type: "string", enum: ["webCall", "outboundPhoneCall", "inboundPhoneCall"] }),
  { in: "query", name: "customerPhone", description: "Exact normalized customer number match.", schema: { type: "string", maxLength: 80 } },
  csvParameter("endedReasons", "Filter by exact persisted ended reasons."),
  { in: "query", name: "createdAtGt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtGe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtLt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "createdAtLe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "startedAtGt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "startedAtGe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "startedAtLt", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "startedAtLe", schema: { type: "string", format: "date-time" } },
  { in: "query", name: "durationMin", description: "Minimum terminal duration in seconds.", schema: { type: "number", minimum: 0, maximum: 604800 } },
  { in: "query", name: "durationMax", description: "Maximum terminal duration in seconds.", schema: { type: "number", minimum: 0, maximum: 604800 } },
  { in: "query", name: "costMin", description: "Minimum persisted Call cost in dollars.", schema: { type: "number", minimum: 0, maximum: 1000000 } },
  { in: "query", name: "costMax", description: "Maximum persisted Call cost in dollars.", schema: { type: "number", minimum: 0, maximum: 1000000 } },
  { in: "query", name: "sortBy", schema: { type: "string", enum: ["createdAt", "startedAt", "duration", "cost"], default: "createdAt" } },
  { in: "query", name: "sortDir", schema: { type: "string", enum: ["asc", "desc"], default: "desc" } },
  { in: "query", name: "cursor", description: "Opaque cursor bound to the normalized filter and sort definition. Reuse with another query returns 400.", schema: { type: "string", maxLength: 4096 } },
  { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 100, default: 25 } },
];

export const CALL_PATHS: Record<string, any> = {
  "/call": {
    get: {
      tags: ["Calls"],
      summary: "List Calls for the authenticated organization",
      description: "Vapi-compatible public list surface. Dashboard-only status/type/range/sort/cursor extensions are intentionally rejected. API-key Assistant allowlists are applied server-side.",
      security: apiKeySecurity,
      parameters: publicListParameters,
      responses: {
        "200": publicCallListResponse,
        "400": errorResponse("Malformed public Call list query"),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("call:read scope missing"),
        "429": rateLimitResponse,
      },
    },
    post: {
      tags: ["Calls"],
      summary: "Create a durable web or outbound Call",
      description: "Saved Assistant targets are enabled. assistantVersion pins an immutable published Assistant version. For any scheduled Call, including a pinned Assistant version, the exact Assistant/Tool runtime snapshot is resolved at execution eligibility so Tool Latest selections are not frozen at schedule creation. Inbound telephony creation, transient Assistant/Phone Number execution, and Squad runtime are not yet enabled.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCallRequest" } } } },
      responses: createResponses,
    },
  },
  "/call/{id}": {
    get: {
      tags: ["Calls"], summary: "Get a Call", security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": callResponse(),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("call:read scope missing or Assistant allowlist denies the Call"),
        "404": errorResponse("Call not found in caller organization/Assistant allowlist"),
        "429": rateLimitResponse,
      },
    },
  },
  "/dashboard/v1/calls": {
    get: {
      tags: ["Dashboard Calls"],
      summary: "List organization Calls with dashboard filters",
      description: "Server-side filtering, deterministic sorting, cursor pagination and total count for Logs → Calls. Nullable startedAt/duration values sort last.",
      security: dashboardSecurity,
      parameters: dashboardListParameters,
      responses: {
        "200": dashboardCallListResponse,
        "400": errorResponse("Malformed cursor/query, cursor/query mismatch, or invalid filter/range"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Insufficient role"),
        "429": rateLimitResponse,
      },
    },
    post: {
      tags: ["Dashboard Calls"], summary: "Create a durable Call from an authenticated dashboard session", security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCallRequest" } } } },
      responses: createResponses,
    },
  },
  "/dashboard/v1/calls/{id}": {
    get: {
      tags: ["Dashboard Calls"], summary: "Get one organization Call with dashboard metadata", security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": callResponse("DashboardCall"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Insufficient role"),
        "404": errorResponse("Call not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
  },
  "/dashboard/v1/logs/calls/filter-options": {
    get: {
      tags: ["Dashboard Calls"],
      summary: "Search historical Calls filter options",
      description: "Options are derived from actual Call history so soft-deleted Assistants and Phone Numbers referenced by historical Calls remain filterable.",
      security: dashboardSecurity,
      parameters: [
        { in: "query", name: "kind", required: true, schema: { type: "string", enum: ["assistant", "phoneNumber", "endedReason"] } },
        { in: "query", name: "q", schema: { type: "string", maxLength: 200, default: "" } },
        { in: "query", name: "cursor", schema: { type: "string", maxLength: 4096 } },
        { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 100, default: 25 } },
      ],
      responses: {
        "200": filterOptionsResponse,
        "400": errorResponse("Malformed/mismatched option cursor or invalid query"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Insufficient role"),
        "429": rateLimitResponse,
      },
    },
  },
};

export const CALL_SCHEMAS: Record<string, any> = {
  CallCustomer: {
    type: "object", additionalProperties: false, required: ["number", "numberE164CheckEnabled"],
    properties: {
      number: { type: "string", minLength: 1, maxLength: 80 },
      numberE164CheckEnabled: { type: "boolean", default: true },
      name: { type: "string", maxLength: 200 },
      email: { type: "string", format: "email", maxLength: 320 },
      externalId: { type: "string", maxLength: 256 },
    },
  },
  CallSchedulePlan: {
    type: "object", additionalProperties: false, required: ["earliestAt"],
    properties: { earliestAt: { type: "string", format: "date-time" }, latestAt: { type: "string", format: "date-time" } },
  },
  CreateCallRequest: {
    type: "object", additionalProperties: false,
    description: "Exactly one Call target is required (saved assistantId is the enabled mode in this phase; transient Assistant/Squad targets are recognized but return 422). Web Calls require transport.type=web and cannot include phone/customer/schedule fields. Outbound phone Calls require exactly one saved phoneNumberId and either customer or customers, with schedulePlan optional. assistantVersion is valid only with assistantId. Unknown top-level properties are rejected.",
    properties: {
      assistantId: { type: "string" },
      assistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Published Assistant label such as v3; valid only with assistantId." },
      assistant: { type: "object", additionalProperties: true, description: "Recognized for compatibility but transient Assistant execution is not enabled in this phase." },
      squadId: { type: "string", description: "Recognized for compatibility but Squad runtime is not enabled in this phase." },
      squad: { type: "object", additionalProperties: true, description: "Recognized for compatibility but Squad runtime is not enabled in this phase." },
      phoneNumberId: { type: "string" },
      phoneNumber: { type: "object", additionalProperties: true, description: "Recognized but transient Phone Number runtime is not enabled in this phase." },
      customer: { $ref: "#/components/schemas/CallCustomer" },
      customers: { type: "array", minItems: 1, maxItems: 1000, items: { $ref: "#/components/schemas/CallCustomer" } },
      schedulePlan: { $ref: "#/components/schemas/CallSchedulePlan" },
      assistantOverrides: { type: "object", additionalProperties: true, default: {}, description: "Secret-bearing/prototype-polluting keys are rejected and the serialized object is capped at 64 KiB." },
      transport: { type: "object", additionalProperties: false, required: ["type"], properties: { type: { type: "string", const: "web" } } },
    },
  },
  SubscriptionLimits: {
    type: "object", additionalProperties: false,
    required: ["concurrencyBlocked", "concurrencyLimit", "remainingConcurrentCalls"],
    properties: {
      concurrencyBlocked: { type: "boolean" },
      concurrencyLimit: { type: "integer", minimum: 0, default: 10 },
      remainingConcurrentCalls: { type: "integer", minimum: 0 },
    },
  },
  Call: {
    type: "object", additionalProperties: false,
    required: ["id", "orgId", "type", "status", "assistantId", "assistantOverrides", "cost", "duration", "startedAt", "endedAt", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" },
      orgId: { type: "string" },
      type: { type: "string", enum: ["webCall", "outboundPhoneCall", "inboundPhoneCall"] },
      status: { type: "string", enum: ["scheduled", "queued", "ringing", "in-progress", "forwarding", "ended"] },
      assistantId: { type: "string" },
      assistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Requested pinned version when supplied." },
      resolvedAssistantVersionId: { type: "string", description: "Exact immutable published Assistant version selected for execution." },
      resolvedAssistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Exact immutable published Assistant version label selected for execution." },
      phoneNumberId: { type: "string" },
      customer: { $ref: "#/components/schemas/CallCustomer" },
      assistantOverrides: { type: "object", additionalProperties: true },
      schedulePlan: { $ref: "#/components/schemas/CallSchedulePlan" },
      cost: { type: "number", minimum: 0 },
      duration: { type: ["number", "null"], minimum: 0, description: "Terminal duration in seconds; null until both startedAt and endedAt exist." },
      endedReason: { type: "string" },
      startedAt: { type: ["string", "null"], format: "date-time", description: "Actual persisted start time. Never synthesized from createdAt." },
      endedAt: { type: ["string", "null"], format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
      subscriptionLimits: { $ref: "#/components/schemas/SubscriptionLimits" },
    },
  },
  DashboardCall: {
    allOf: [
      { $ref: "#/components/schemas/Call" },
      {
        type: "object",
        required: ["assistantName", "assistantDeleted", "phoneNumber", "phoneNumberName", "phoneNumberDeleted"],
        properties: {
          assistantName: { type: "string" },
          assistantDeleted: { type: "boolean" },
          phoneNumber: { type: ["string", "null"] },
          phoneNumberName: { type: ["string", "null"] },
          phoneNumberDeleted: { type: "boolean" },
        },
      },
    ],
  },
  CallFilterOption: {
    type: "object", additionalProperties: false, required: ["id", "label"],
    properties: {
      id: { type: "string" },
      label: { type: "string" },
      deleted: { type: "boolean", description: "Present for Assistant/Phone Number options when the referenced resource has been soft-deleted." },
    },
  },
};
