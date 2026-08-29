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
  description: "Calls matching the current Vapi-compatible public query surface. Saved Squad-backed Calls expose squadId in the Call representation.",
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

const webSessionResponses = {
  "201": {
    description: "A short-lived, least-privilege participant credential for the durable room bound to this exact web Call.",
    content: { "application/json": { schema: { $ref: "#/components/schemas/WebRuntimeAdmission" } } },
  },
  "401": errorResponse("Authentication missing or invalid"),
  "403": errorResponse("call:write permission missing or the API-key Assistant allowlist denies this Call"),
  "404": errorResponse("Call not found in the authenticated organization"),
  "409": errorResponse("Call is not a web Call, already ended, lacks an exact admitted published runtime, or its durable dispatcher runtime is not ready yet"),
  "422": errorResponse("Malformed Call id"),
  "429": rateLimitResponse,
  "503": errorResponse("Realtime participant credential issuance is unavailable and may be retried"),
};

const createResponses = {
  "201": {
    description: "Created. Batch requests return an array; single/web requests return one Call. Saved Squad targets retain squadId while the accepted Call runtime materializes the Squad entry Assistant. subscriptionLimits is informational; durable dispatcher leases remain authoritative for concurrency admission.",
    content: { "application/json": { schema: { oneOf: [
      { $ref: "#/components/schemas/Call" },
      { type: "array", minItems: 1, maxItems: 1000, items: { $ref: "#/components/schemas/Call" } },
    ] } } },
  },
  "401": errorResponse("Authentication missing or invalid"),
  "403": errorResponse("call:write permission/scope missing or Assistant allowlist denies the Assistant/Squad entry target"),
  "404": errorResponse("Saved Assistant, saved Squad, published version, or saved Phone Number is not accessible in the caller organization"),
  "409": errorResponse("Assistant/dependency state is not publishable/executable, or the idempotency key was reused with a different request"),
  "422": errorResponse("Request validation failed or a not-yet-enabled transient Assistant/Squad/Phone Number target was requested"),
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
  csvParameter("assistantIds", "Filter by Assistant-primary Call targets."),
  csvParameter("squadIds", "Dashboard-only filter by saved Squad-primary Call targets. Values are deduplicated and normalized for cursor identity."),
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
      description: "Vapi-compatible public list surface. Saved Squad Calls expose squadId in the response, but the Phase 1B.1 Squad multi-select filter is intentionally dashboard-only; public dashboard extensions such as statuses/types/sort/cursor/squadIds are rejected. API-key Assistant allowlists are applied server-side, including Squad entry Assistants.",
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
      description: "Saved Assistant and saved Squad targets are enabled. A saved Squad is locked in the caller organization, its first/entry Assistant is materialized into the accepted Assistant runtime, and the historical squadId is retained on the Call. Full multi-member handoff/orchestration remains a later Squad-runtime slice. assistantVersion pins an immutable published Assistant version and is valid only for direct assistantId targets. For any scheduled Call, the exact Assistant/Tool runtime snapshot is resolved at execution eligibility so Tool Latest selections are not frozen at schedule creation. Inbound telephony creation and transient Assistant/Squad/Phone Number execution are not enabled here.",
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
        "403": errorResponse("call:read scope missing or Assistant allowlist denies the Call/Squad entry Assistant"),
        "404": errorResponse("Call not found in caller organization/Assistant allowlist"),
        "429": rateLimitResponse,
      },
    },
  },
  "/call/{id}/web-session": {
    post: {
      tags: ["Calls"],
      summary: "Admit the caller into an existing web Call room",
      description: "Returns a short-lived participant token only after the durable Call dispatcher has made this organization-owned web runtime ready. This endpoint never provisions execution and never accepts organization, Assistant, version, room, participant identity, or provider input: all execution identity comes from the authenticated principal and the Call's immutable admission resolution.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: webSessionResponses,
    },
  },
  "/dashboard/v1/calls": {
    get: {
      tags: ["Dashboard Calls"],
      summary: "List organization Calls with dashboard filters",
      description: "Server-side filtering, deterministic sorting, cursor pagination and total count for Logs → Calls. Assistant and Squad target filters are disjoint primary-target filters; multiple values are OR-within-group and separate filter groups compose with AND. Nullable startedAt/duration values sort last.",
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
  "/dashboard/v1/calls/{id}/web-session": {
    post: {
      tags: ["Dashboard Calls"],
      summary: "Admit the dashboard caller into an existing web Call room",
      description: "Dashboard-session equivalent of the public web-session admission endpoint. The persisted Call and its exact published runtime resolution are authoritative; editor state is never read.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: webSessionResponses,
    },
  },
  "/dashboard/v1/logs/calls/filter-options": {
    get: {
      tags: ["Dashboard Calls"],
      summary: "Search historical Calls filter options",
      description: "Options are derived from actual Call history so soft-deleted Assistants, Squads and Phone Numbers referenced by historical Calls remain filterable. Squad search matches persisted display name and Squad ID.",
      security: dashboardSecurity,
      parameters: [
        { in: "query", name: "kind", required: true, schema: { type: "string", enum: ["assistant", "squad", "phoneNumber", "endedReason"] } },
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
  "/dashboard/v1/logs/calls/filter-options/selected": {
    get: {
      tags: ["Dashboard Calls"],
      summary: "Hydrate selected Calls filter option labels",
      description: "Dashboard-only batch hydration for selected remote filter IDs that are part of the authenticated organization's Calls-log option domain. Assistant, Squad and Phone Number labels are returned only when the requested value is referenced by a Call in that organization using the same filter semantics as the Calls log; soft-deleted referenced resources remain hydratable for historical Calls. Unknown IDs, foreign resources, and same-organization resources never referenced by a Call are silently omitted without disclosure. This endpoint is intentionally separate from search pagination.",
      security: dashboardSecurity,
      parameters: [
        { in: "query", name: "kind", required: true, schema: { type: "string", enum: ["assistant", "squad", "phoneNumber", "endedReason"] } },
        {
          in: "query",
          name: "ids",
          required: true,
          description: "Selected Calls-log option IDs to hydrate. Values are trimmed, deduplicated, normalized and bounded to 100.",
          schema: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1, maxLength: 256 } },
          style: "form",
          explode: true,
        },
      ],
      responses: {
        "200": {
          description: "Authoritative labels for selected IDs inside the authenticated organization's Calls-log option domain. Unknown, foreign and non-Call-visible values are omitted without disclosure.",
          content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/CallFilterOption" } } } },
        },
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Insufficient role"),
        "422": errorResponse("Invalid kind, missing/empty IDs, too many IDs, or unknown query fields"),
        "429": rateLimitResponse,
      },
    },
  },
};

export const CALL_SCHEMAS: Record<string, any> = {
  WebRuntimeAdmission: {
    type: "object",
    additionalProperties: false,
    required: ["sessionId", "provider", "serverUrl", "participantToken", "expiresAt"],
    properties: {
      sessionId: { type: "string", pattern: "^rts_[0-9a-hjkmnp-tv-z]{26}$" },
      provider: { type: "string", enum: ["livekit"] },
      serverUrl: { type: "string", format: "uri", description: "Realtime WebSocket endpoint." },
      participantToken: { type: "string", minLength: 1, description: "Short-lived credential scoped to joining this room, microphone publication, and audio subscription." },
      expiresAt: { type: "string", format: "date-time" },
    },
  },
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
    description: "Exactly one Call target is required. Saved assistantId and saved squadId are enabled; transient Assistant/Squad targets are recognized but return 422. A saved Squad retains squadId and materializes its authoritative entry Assistant into the accepted Call runtime. Web Calls require transport.type=web and cannot include phone/customer/schedule fields. Outbound phone Calls require exactly one saved phoneNumberId and either customer or customers, with schedulePlan optional. assistantVersion is valid only with assistantId. Unknown top-level properties are rejected.",
    properties: {
      assistantId: { type: "string" },
      assistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Published Assistant label such as v3; valid only with direct assistantId." },
      assistant: { type: "object", additionalProperties: true, description: "Recognized for compatibility but transient Assistant execution is not enabled in this slice." },
      squadId: { type: "string", description: "Saved Squad target. The Squad must be active and owned by the authenticated organization." },
      squad: { type: "object", additionalProperties: true, description: "Recognized for compatibility but transient Squad execution is not enabled in this slice." },
      phoneNumberId: { type: "string" },
      phoneNumber: { type: "object", additionalProperties: true, description: "Recognized but transient Phone Number runtime is not enabled in this phase." },
      customer: { $ref: "#/components/schemas/CallCustomer" },
      customers: { type: "array", minItems: 1, maxItems: 1000, items: { $ref: "#/components/schemas/CallCustomer" } },
      schedulePlan: { $ref: "#/components/schemas/CallSchedulePlan" },
      assistantOverrides: { type: "object", additionalProperties: true, default: {}, description: "Call-start overrides, including variableValues. Secret-bearing/prototype-polluting keys are rejected and the serialized object is capped at 64 KiB." },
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
      assistantId: { type: "string", description: "Executable Assistant identity. For saved Squad Calls this is the persisted Squad entry Assistant; squadId remains the authoritative primary target identity." },
      squadId: { type: "string", description: "Saved Squad identity when the Call was created through a persisted Squad target." },
      assistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Requested pinned version when supplied for a direct Assistant target." },
      resolvedAssistantVersionId: { type: "string", description: "Exact immutable published Assistant version selected for execution." },
      resolvedAssistantVersion: { type: "string", pattern: "^v[1-9][0-9]*$", description: "Exact immutable published Assistant version label selected for execution." },
      phoneNumberId: { type: "string" },
      customer: { $ref: "#/components/schemas/CallCustomer" },
      assistantOverrides: { type: "object", additionalProperties: true },
      artifact: {
        type: "object",
        readOnly: true,
        additionalProperties: false,
        required: ["variableValues"],
        description: "Final call-scoped variable values. Omitted under Zero Data Retention and before runtime completion.",
        properties: { variableValues: { type: "object", additionalProperties: true } },
      },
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
        required: ["assistantName", "assistantDeleted", "squadName", "squadDeleted", "phoneNumber", "phoneNumberName", "phoneNumberDeleted"],
        properties: {
          assistantName: { type: "string", description: "Materialized Assistant display name; for Squad Calls this is the entry Assistant." },
          assistantDeleted: { type: "boolean" },
          squadName: { type: ["string", "null"], description: "Historical Squad display name for Squad-backed Calls." },
          squadDeleted: { type: "boolean", description: "True when the persisted historical Squad has since been soft-deleted." },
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
      deleted: { type: "boolean", description: "Present for Assistant/Squad/Phone Number options when the referenced historical resource has been soft-deleted." },
    },
  },
};
