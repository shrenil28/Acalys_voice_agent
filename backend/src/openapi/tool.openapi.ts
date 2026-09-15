const dashboardSecurity = [{ DashboardSession: [] }];

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});

const etagHeader = {
  ETag: {
    description: "Strong revision tag. Send it back in If-Match for conflict-safe writes.",
    schema: { type: "string", example: '"7"' },
  },
};

const toolResponse = (description = "Tool") => ({
  description,
  headers: etagHeader,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Tool" } } },
});

export const TOOL_PATHS: Record<string, any> = {
  "/dashboard/v1/tools": {
    get: {
      tags: ["Tools"],
      summary: "List active organization tools",
      description: "Returns the current editable representation of every non-deleted tool in the caller organization. Secret header values are decrypted only for this authorized dashboard response and are never persisted in plaintext or emitted into audit/outbox payloads.",
      security: dashboardSecurity,
      responses: {
        "200": {
          description: "Tools",
          content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Tool" } } } },
        },
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Insufficient role"),
      },
    },
    post: {
      tags: ["Tools"],
      summary: "Create a tool from the current frontend draft seed",
      description: "The server owns ids and nested default ids. The create request intentionally accepts only name + apiType, matching the current Acalys create menu. Idempotency-Key safely replays the original resource for the same organization/route/request.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/CreateToolRequest" } } },
      },
      responses: {
        "201": toolResponse("Created"),
        "409": errorResponse("Idempotency key was reused with different request data"),
        "422": errorResponse("Validation failed"),
      },
    },
  },
  "/dashboard/v1/tools/{id}": {
    get: {
      tags: ["Tools"],
      summary: "Get one organization tool",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": toolResponse(),
        "404": errorResponse("Tool not found in caller organization"),
      },
    },
    patch: {
      tags: ["Tools"],
      summary: "Partially edit a tool draft",
      description: "Nested object fields merge; supplied arrays replace the previous array. Any semantic edit marks the tool Draft. Empty/intermediate editor states are allowed here and are validated for executability only at Publish. Server-owned fields (id, apiType, version, draft, createdAt) are rejected. Existing server-owned nested ids are retained only when they already belong to this tool; client-invented/cross-tool/duplicate nested ids are replaced.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/PatchToolRequest" } } },
      },
      responses: {
        "200": toolResponse("Updated; semantic no-ops preserve revision and draft state"),
        "404": errorResponse("Tool or referenced organization-owned resource not found"),
        "412": errorResponse("Tool revision mismatch"),
        "422": errorResponse("Validation failed"),
      },
    },
    delete: {
      tags: ["Tools"],
      summary: "Soft-delete a tool",
      description: "Deletion is organization-scoped and revision-guarded when If-Match is supplied. Historical audit/outbox records remain durable.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }],
      responses: {
        "204": { description: "Deleted" },
        "404": errorResponse("Tool not found in caller organization"),
        "412": errorResponse("Tool revision mismatch"),
      },
    },
  },
  "/dashboard/v1/tools/{id}/publish": {
    post: {
      tags: ["Tools", "Tool Versions"],
      summary: "Validate the current draft and publish a new immutable tool version",
      description: "Publish enforces runtime invariants that are intentionally relaxed while editing. A dirty draft becomes the next immutable numbered version and current published version. The first publish establishes v1 for legacy/unversioned seeded state. Publishing with no draft and an existing current version is a true no-op. Historical HTTP header plaintext never enters snapshot JSON; encrypted version-header envelopes are stored separately and integrity-bound to the snapshot.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }],
      requestBody: {
        required: false,
        content: { "application/json": { schema: { $ref: "#/components/schemas/PublishToolVersionRequest" } } },
      },
      responses: {
        "200": toolResponse("Published, or unchanged when no draft exists"),
        "404": errorResponse("Tool or referenced organization-owned resource not found"),
        "412": errorResponse("Tool revision mismatch"),
        "422": errorResponse("Draft is not executable"),
      },
    },
  },
  "/dashboard/v1/tools/{id}/draft/diff": {
    get: {
      tags: ["Tools", "Tool Versions"],
      summary: "Review the caller's own tool draft against the current published version",
      description: "Returns a deterministic structural diff of the canonical logical Tool configuration. Storage metadata and editor-owned nested ids are excluded, so a save that changed nothing produces no changes. HTTP header VALUES are never returned in any form: a value-only rotation appears as a `/headers/{index}/value` change carrying redacted markers, so the rotation stays visible without the diff disclosing either value. Before the first publication `baseVersion` is null and every field is reported as an addition. Unlike the Assistant review this returns no reviewToken: the ETag is the caller's effective revision, which moves on any draft edit AND on any publication, so replaying it as If-Match to Publish already enforces the reviewed baseline.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": {
          description: "Current publish review",
          headers: {
            ETag: { description: "The caller's effective Tool revision. Reuse as If-Match when publishing.", schema: { type: "string", example: "\"7\"" } },
            "Cache-Control": { schema: { type: "string", example: "private, no-store" } },
          },
          content: { "application/json": { schema: { $ref: "#/components/schemas/ToolDraftDiff" } } },
        },
        "403": errorResponse("Draft review requires a dashboard user identity"),
        "404": errorResponse("Tool not found in caller organization"),
      },
    },
  },
  "/dashboard/v1/tools/{id}/draft": {
    delete: {
      tags: ["Tools", "Tool Versions"],
      summary: "Discard only the caller's unpublished tool draft",
      description: "Deletes only the signed-in user's draft and its encrypted draft-only header rows. The live published Tool and every teammate draft remain untouched. If the caller has no draft this is a retry-safe no-op rather than a 404, so a double-click converges.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }],
      responses: {
        "200": toolResponse("Caller draft discarded; shared current Tool returned"),
        "403": errorResponse("Discarding a draft requires a dashboard user identity"),
        "404": errorResponse("Tool not found in caller organization"),
        "412": errorResponse("Caller Tool draft/materialized revision mismatch"),
      },
    },
  },
  "/dashboard/v1/tools/{toolId}/versions": {
    get: {
      tags: ["Tool Versions"],
      summary: "List immutable published versions of a tool",
      description: "Newest first. Only one version is current. Secret HTTP header values are never returned in version history.",
      security: dashboardSecurity,
      parameters: [{ in: "path", name: "toolId", required: true, schema: { type: "string" } }],
      responses: {
        "200": { description: "Tool versions", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ToolVersionSummary" } } } } },
        "404": errorResponse("Tool not found in caller organization"),
      },
    },
  },
  "/dashboard/v1/tools/{toolId}/versions/{versionId}": {
    get: {
      tags: ["Tool Versions"],
      summary: "Get a secret-free immutable tool version snapshot",
      description: "The server verifies the canonical snapshot hash, encrypted-header envelope fingerprints, and AES-GCM authentication tags before returning metadata. Header plaintext remains server-only.",
      security: dashboardSecurity,
      parameters: [
        { in: "path", name: "toolId", required: true, schema: { type: "string" } },
        { in: "path", name: "versionId", required: true, schema: { type: "string" } },
      ],
      responses: { "200": { description: "Tool version", content: { "application/json": { schema: { $ref: "#/components/schemas/ToolVersionDetail" } } } }, "404": errorResponse("Tool version not found") },
    },
    patch: {
      tags: ["Tool Versions"],
      summary: "Edit human-readable tool version metadata",
      description: "Only name and description may change. Snapshot content, numbering, hash, creator and publication facts are immutable at both application and database layers.",
      security: dashboardSecurity,
      parameters: [
        { in: "path", name: "toolId", required: true, schema: { type: "string" } },
        { in: "path", name: "versionId", required: true, schema: { type: "string" } },
      ],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PatchToolVersionRequest" } } } },
      responses: { "200": { description: "Updated metadata", content: { "application/json": { schema: { $ref: "#/components/schemas/ToolVersionDetail" } } } }, "404": errorResponse("Tool version not found"), "422": errorResponse("Validation failed") },
    },
  },
  "/dashboard/v1/tools/{toolId}/versions/{versionId}/compare": {
    get: {
      tags: ["Tool Versions"],
      summary: "Compare a published tool version with the version preceding it",
      description: "The predecessor is the next-lower version NUMBER, not the next-older timestamp, so two versions published in the same clock tick still order deterministically. The diff covers the canonical logical configuration only; HTTP header values are reported as redacted markers and never disclosed. The first version has no predecessor and returns 409 rather than comparing against nothing.",
      security: dashboardSecurity,
      parameters: [
        { in: "path", name: "toolId", required: true, schema: { type: "string" } },
        { in: "path", name: "versionId", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": { description: "Version comparison", content: { "application/json": { schema: { $ref: "#/components/schemas/ToolVersionComparison" } } } },
        "404": errorResponse("Tool version not found in caller organization"),
        "409": errorResponse("The first version has no previous version to compare against"),
      },
    },
  },
  "/dashboard/v1/tools/{toolId}/versions/{versionId}/export": {
    get: {
      tags: ["Tool Versions"],
      summary: "Export one immutable tool version as canonical JSON",
      description: "Exports the SELECTED immutable version, never the caller's draft and never whatever is current today. The snapshot is secret-free by construction: header values live in encrypted child rows outside this JSON and appear only as integrity hashes, and an attached credential appears as its organization-owned reference id rather than its contents. Snapshot hash and header envelopes are verified before the export is returned.",
      security: dashboardSecurity,
      parameters: [
        { in: "path", name: "toolId", required: true, schema: { type: "string" } },
        { in: "path", name: "versionId", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Immutable version snapshot",
          headers: {
            "Content-Disposition": { description: "Attachment filename built from a sanitized tool id and version label.", schema: { type: "string" } },
            "Cache-Control": { schema: { type: "string", example: "private, no-store" } },
          },
          content: { "application/json": { schema: { $ref: "#/components/schemas/ToolVersionSnapshot" } } },
        },
        "404": errorResponse("Tool version not found in caller organization"),
      },
    },
  },
  "/dashboard/v1/tools/{toolId}/versions/{versionId}/restore": {
    post: {
      tags: ["Tool Versions"],
      summary: "Restore a published tool version into the editable draft",
      description: "Restoring a tool does not change the current published version. It copies the historical configuration into the draft, recreates editor-owned nested ids, restores encrypted header values server-side, and requires a later Publish to make it live. Missing historical credential/assistant dependencies return 409 instead of silently creating a broken tool.",
      security: dashboardSecurity,
      parameters: [
        { in: "path", name: "toolId", required: true, schema: { type: "string" } },
        { in: "path", name: "versionId", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/IfMatch" },
      ],
      responses: {
        "200": toolResponse("Historical configuration loaded into draft"),
        "404": errorResponse("Tool/version not found in caller organization"),
        "409": errorResponse("A dependency referenced by the historical version is no longer active"),
        "412": errorResponse("Tool revision mismatch"),
      },
    },
  },
};

const nestedId = {
  type: "string",
  description: "Opaque server-owned nested id. Input ids are hints only; ids that are new, duplicated, or do not already belong to this tool are replaced by the server.",
};

const schemaProperty = {
  type: "object",
  additionalProperties: false,
  required: ["name", "type", "defaultValue", "description", "enumValues", "required"],
  properties: {
    id: nestedId,
    name: { type: "string", maxLength: 256 },
    type: { type: "string", enum: ["string", "integer", "number", "boolean", "object", "array"] },
    defaultValue: { type: "string", maxLength: 16000 },
    description: { type: "string", maxLength: 4000 },
    enumValues: { type: "array", maxItems: 200, items: { type: "string", maxLength: 1000 } },
    required: { type: "boolean" },
    properties: {
      type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolSchemaProperty" },
      description: "An object property's children. Tool parameters nest at most 5 levels; SIP headers never nest.",
    },
    items: { $ref: "#/components/schemas/ToolSchemaProperty", description: "An array property's element definition." },
    pattern: {
      type: "string", maxLength: 256,
      description: "Strings only. Enforced on the model's argument, and refused at publish if it uses backreferences, lookbehind or nested repetition.",
    },
    format: {
      type: "string", enum: ["date-time", "date", "time", "email", "uri", "uuid", "hostname", "ipv4", "ipv6"],
      description: "Strings only. Advertised to the model as guidance; never enforced.",
    },
  },
};

const schemaBlock = {
  type: "object",
  additionalProperties: false,
  required: ["properties", "locked"],
  properties: {
    properties: { type: "array", maxItems: 250, items: schemaProperty },
    locked: { type: "boolean" },
  },
};

const toolApiTypes = [
  "transferCall", "endCall", "voicemail", "dtmf", "sms", "sipRequest", "handoff", "query",
  "apiRequest", "mcp", "slack.message.send", "google.sheets.row.append",
  "google.calendar.event.create", "google.calendar.availability.check",
  "gohighlevel.calendar.event.create", "gohighlevel.calendar.availability.check",
  "gohighlevel.contact.create", "gohighlevel.contact.get", "function",
];

export const TOOL_SCHEMAS: Record<string, any> = {
  ToolApiType: { type: "string", enum: toolApiTypes },
  ToolTransferPlan: {
    type: "object", additionalProperties: false,
    required: ["mode", "sipVerb", "fallbackMessage", "endCallIfTransferFails"],
    properties: {
      mode: { type: "string", enum: ["blind-transfer", "warm-transfer", "warm-transfer-with-summary"] },
      sipVerb: { type: "string", enum: ["refer", "dial", "bye"] },
      fallbackMessage: { type: "string", maxLength: 4000 },
      endCallIfTransferFails: { type: "boolean" },
    },
  },
  ToolDestination: {
    type: "object", additionalProperties: false,
    required: ["kind", "phoneNumber", "enforceE164", "extension", "callerId", "sipUri", "messageToCustomer", "description", "transferPlan"],
    properties: {
      id: nestedId,
      kind: { type: "string", enum: ["phone", "sip"] },
      phoneNumber: { type: "string", maxLength: 128 },
      enforceE164: { type: "boolean" },
      extension: { type: "string", maxLength: 64 },
      callerId: { type: "string", maxLength: 128 },
      sipUri: { type: "string", maxLength: 2048 },
      messageToCustomer: { type: "string", maxLength: 4000 },
      description: { type: "string", maxLength: 1000 },
      transferPlan: { $ref: "#/components/schemas/ToolTransferPlan" },
    },
  },
  ToolMessageCondition: {
    type: "object", additionalProperties: false,
    required: ["parameter", "operator", "value"],
    properties: {
      id: nestedId,
      parameter: { type: "string", maxLength: 256 },
      operator: { type: "string", enum: ["==", "!=", ">", ">=", "<", "<="] },
      value: { type: "string", maxLength: 4000 },
    },
  },
  ToolMessage: {
    type: "object", additionalProperties: false,
    required: ["trigger", "option", "variantMode", "variants", "waitForSpoken", "content", "aiGenerated", "endCallAfterSpoken", "timingMs", "conditions"],
    properties: {
      id: nestedId,
      trigger: { type: "string", enum: ["request-start", "request-complete", "request-failed", "request-response-delayed"] },
      option: { type: "string", enum: ["default", "none", "custom"] },
      variantMode: { type: "boolean" },
      variants: { type: "array", maxItems: 50, items: { type: "string", maxLength: 4000 } },
      waitForSpoken: { type: "boolean" },
      content: { type: "string", maxLength: 8000 },
      aiGenerated: { type: "boolean" },
      endCallAfterSpoken: { type: "boolean" },
      timingMs: { type: "integer", minimum: 0, maximum: 3600000 },
      conditions: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolMessageCondition" } },
    },
  },
  ToolSchemaProperty: schemaProperty,
  ToolSchemaBlock: schemaBlock,
  ToolVoicemailConfig: {
    type: "object", additionalProperties: false,
    required: ["mode", "script", "beepDetection"],
    properties: { mode: { type: "string", enum: ["assistant", "custom", "skip"] }, script: { type: "string", maxLength: 8000 }, beepDetection: { type: "boolean" } },
  },
  ToolDtmfConfig: { type: "object", additionalProperties: false, required: ["sendViaSipInfo"], properties: { sendViaSipInfo: { type: "boolean" } } },
  ToolSmsConfig: {
    type: "object", additionalProperties: false, required: ["fromNumber", "toNumber", "messageBody"],
    properties: { fromNumber: { type: "string", maxLength: 128 }, toNumber: { type: "string", maxLength: 128 }, messageBody: { type: "string", maxLength: 8000 } },
  },
  ToolSipRequestConfig: {
    type: "object", additionalProperties: false,
    required: ["verb", "headers", "bodyMode", "bodyRaw", "body"],
    properties: {
      verb: { type: "string", enum: ["INFO", "MESSAGE", "NOTIFY"] },
      headers: { $ref: "#/components/schemas/ToolSchemaBlock" },
      bodyMode: { type: "string", enum: ["raw", "schema"] },
      bodyRaw: { type: "string", maxLength: 32000 },
      body: { $ref: "#/components/schemas/ToolSchemaBlock" },
    },
  },
  ToolHandoffDestination: {
    type: "object", additionalProperties: false,
    required: ["type", "assistantName", "assistantId", "contextPlan", "description"],
    properties: {
      id: nestedId,
      type: { type: "string", enum: ["assistant", "dynamic", "squad"] },
      assistantName: { type: "string", maxLength: 256 },
      assistantId: { type: "string", maxLength: 100 },
      contextPlan: { type: "string", enum: ["all", "none", "last-n", "user-assistant"] },
      description: { type: "string", maxLength: 1000 },
    },
  },
  ToolHandoffConfig: {
    type: "object", additionalProperties: false, required: ["destinations"],
    properties: { destinations: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolHandoffDestination" } } },
  },
  ToolKnowledgeBase: {
    type: "object", additionalProperties: false,
    required: ["name", "description", "model", "fileIds"],
    properties: {
      id: nestedId,
      name: { type: "string", maxLength: 120 },
      description: { type: "string", maxLength: 999 },
      model: { type: "string", maxLength: 160 },
      fileIds: { type: "array", maxItems: 500, items: { type: "string", minLength: 1, maxLength: 100 } },
    },
  },
  ToolQueryConfig: {
    type: "object", additionalProperties: false, required: ["knowledgeBases"],
    properties: { knowledgeBases: { type: "array", maxItems: 50, items: { $ref: "#/components/schemas/ToolKnowledgeBase" } } },
  },
  ToolHttpHeader: {
    type: "object", additionalProperties: false, required: ["name", "value"],
    description: "Header value is encrypted at rest. It is returned only to an authorized dashboard editor and never copied to audit/outbox records.",
    properties: { id: nestedId, name: { type: "string", maxLength: 512 }, value: { type: "string", maxLength: 16000 } },
  },
  ToolStaticBodyField: {
    type: "object", additionalProperties: false, required: ["key", "type", "value"],
    properties: { id: nestedId, key: { type: "string", maxLength: 256 }, type: { type: "string", enum: ["String", "Number", "Boolean", "Object"] }, value: { type: "string", maxLength: 32000 } },
  },
  ToolResponseVariable: {
    type: "object", additionalProperties: false, required: ["name", "type", "required", "description"],
    properties: { id: nestedId, name: { type: "string", maxLength: 256 }, type: { type: "string", enum: ["String", "Number", "Boolean", "Object"] }, required: { type: "boolean" }, description: { type: "string", maxLength: 4000 } },
  },
  ToolResponseAlias: {
    type: "object", additionalProperties: false, required: ["from", "to"],
    properties: {
      id: nestedId,
      from: { type: "string", maxLength: 512, description: "A response path. Empty when the alias is an expression." },
      to: { type: "string", maxLength: 512 },
      expression: {
        type: "string", maxLength: 2000,
        description: "A Liquid expression over the variables extracted from this response only, rendered strictly into a string: a missing value fails the extraction.",
      },
    },
  },
  ToolSharedContext: {
    type: "object", additionalProperties: false, required: ["customer", "phoneNumber", "conversation", "variables"],
    description: "Conversational context this Function Tool may share with its server, each an explicit opt-in. Effective only where the organization is not in HIPAA mode and the active Assistant is not in privacy mode; the call's execution identity is always shared. Protected variables, credentials, headers and secrets are never shared, and every section has a hard size limit.",
    properties: { customer: { type: "boolean" }, phoneNumber: { type: "boolean" }, conversation: { type: "boolean" }, variables: { type: "boolean", description: "Not available with compatible-tool-call-envelope, whose schema has no field for variables." } },
  },
  ToolRetryPolicy: {
    type: "object", additionalProperties: false,
    required: ["strategy", "maxRetries", "baseDelaySeconds", "maxDelaySeconds", "nonRetryableStatusCodes"],
    description: "Retries for a Function Tool request, in the same shape as the Assistant Runtime Server retry policy. Absent means no retries. Only a request that provably never reached the server, or a 429 or 5xx response not listed here, is retried; a timeout or dropped connection after sending, and any other 4xx, never is. A synchronous Tool's attempts and delays all fit inside its own timeout; an async execution's fit inside its deadline.",
    properties: {
      strategy: { type: "string", enum: ["fixed", "exponential"] },
      maxRetries: { type: "integer", minimum: 0, maximum: 10 },
      baseDelaySeconds: { type: "integer", minimum: 1, maximum: 60 },
      maxDelaySeconds: { type: "integer", minimum: 1, maximum: 600, description: "The ceiling an exponential delay never exceeds. Must be at least baseDelaySeconds." },
      nonRetryableStatusCodes: { type: "array", maxItems: 40, items: { type: "integer", minimum: 100, maximum: 599 } },
    },
  },
  ToolFunctionConfig: {
    type: "object", additionalProperties: false,
    required: ["serverUrl", "requestUrl", "httpMethod", "timeoutSec", "credential", "headers", "staticIps", "encryptedPaths", "staticBodyFields", "responseVariables", "aliases"],
    properties: {
      protocol: { type: "string", enum: ["direct", "tool-call-envelope", "compatible-tool-call-envelope"], description: "How a Function Tool call travels. Absent means direct: the arguments sent as they are. tool-call-envelope sends the native Acalys envelope; compatible-tool-call-envelope sends the external-compatible envelope. All use the same secure transport and credentials." },
      sharedContext: { $ref: "#/components/schemas/ToolSharedContext" }, retryPolicy: { $ref: "#/components/schemas/ToolRetryPolicy" },
      serverUrl: { type: "string", maxLength: 2048 },
      requestUrl: { type: "string", maxLength: 2048 },
      httpMethod: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
      timeoutSec: { type: "integer", minimum: 1, maximum: 300, description: "At most 60 for a synchronous Tool, because the caller waits in silence; up to 300 only for an async Tool." },
      credential: { type: "string", description: "Credential id or literal 'none'. Never a secret." },
      headers: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolHttpHeader" } },
      staticIps: { type: "boolean" },
      encryptedPaths: { type: "array", maxItems: 500, items: { type: "string", maxLength: 1000 } },
      staticBodyFields: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolStaticBodyField" } },
      responseVariables: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseVariable" } },
      aliases: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseAlias" } },
    },
  },
  ToolIntegrationConfig: {
    type: "object", additionalProperties: false,
    required: ["mcpProtocol", "spreadsheetId", "sheetRange", "calendarId", "timezone", "useCustomerPhone"],
    properties: {
      mcpProtocol: { type: "string", enum: ["shttp", "sse"] },
      spreadsheetId: { type: "string", maxLength: 512 }, sheetRange: { type: "string", maxLength: 512 },
      calendarId: { type: "string", maxLength: 512 }, timezone: { type: "string", maxLength: 120 },
      useCustomerPhone: { type: "boolean" },
    },
  },
  Tool: {
    type: "object", additionalProperties: false,
    required: ["id", "name", "apiType", "version", "latestVersion", "draft", "description", "destinations", "async", "strict", "parameters", "voicemail", "dtmf", "sms", "sip", "handoff", "query", "fn", "integration", "messages", "createdAt"],
    properties: {
      id: { type: "string", example: "tool_01..." },
      name: { type: "string", maxLength: 120 },
      apiType: { $ref: "#/components/schemas/ToolApiType" },
      version: { type: "string" },
      latestVersion: { type: "string", nullable: true, description: "Current published Tool version label. Null until the Tool has been published at least once; remains set while a user has a newer private draft." },
      draft: { type: "boolean" },
      description: { type: "string", maxLength: 1000 },
      destinations: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolDestination" } },
      async: { type: "boolean" }, strict: { type: "boolean" },
      parameters: { $ref: "#/components/schemas/ToolSchemaBlock" },
      voicemail: { $ref: "#/components/schemas/ToolVoicemailConfig" },
      dtmf: { $ref: "#/components/schemas/ToolDtmfConfig" },
      sms: { $ref: "#/components/schemas/ToolSmsConfig" },
      sip: { $ref: "#/components/schemas/ToolSipRequestConfig" },
      handoff: { $ref: "#/components/schemas/ToolHandoffConfig" },
      query: { $ref: "#/components/schemas/ToolQueryConfig" },
      fn: { $ref: "#/components/schemas/ToolFunctionConfig" },
      integration: { $ref: "#/components/schemas/ToolIntegrationConfig" },
      messages: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/ToolMessage" } },
      rejectionPlan: {
        $ref: "#/components/schemas/RejectionPlan",
        description: "When a call of this Tool is refused rather than performed. Honoured by Function, API Request and Voicemail Tools; the model is told the call was rejected, and the message is spoken when set.",
      },
      createdAt: { type: "string", format: "date-time" },
    },
  },
  CreateToolRequest: {
    type: "object", additionalProperties: false, required: ["name", "apiType"],
    properties: { name: { type: "string", minLength: 1, maxLength: 120 }, apiType: { $ref: "#/components/schemas/ToolApiType" } },
  },
  PatchToolRequest: {
    type: "object", additionalProperties: false, minProperties: 1,
    description: "Editable AcalysTool fields only. Backend-owned id/apiType/version/draft/createdAt are intentionally absent.",
    properties: {
      name: { type: "string", maxLength: 120 }, description: { type: "string", maxLength: 1000 },
      destinations: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolDestination" } },
      async: { type: "boolean" }, strict: { type: "boolean" }, parameters: { $ref: "#/components/schemas/ToolSchemaBlock" },
      voicemail: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  PublishToolVersionRequest: {
    type: "object", additionalProperties: false,
    properties: { name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", maxLength: 4000 } },
  },
  PatchToolVersionRequest: {
    type: "object", additionalProperties: false, minProperties: 1,
    properties: { name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", maxLength: 4000 } },
  },
  ToolVersionHeaderSnapshot: {
    type: "object", additionalProperties: false, required: ["name", "encryptedValueHash"],
    description: "Secret-free header history metadata. encryptedValueHash fingerprints the randomized encrypted envelope, not the plaintext secret.",
    properties: {
      name: { type: "string", maxLength: 512 },
      encryptedValueHash: { type: "string", pattern: "^[0-9a-f]{64}$", readOnly: true },
    },
  },
  ToolVersionSummary: {
    type: "object",
    required: ["id", "toolId", "versionNumber", "label", "name", "description", "sourceRevision", "snapshotHash", "publishedAt", "current", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" }, toolId: { type: "string" }, versionNumber: { type: "integer", minimum: 1 }, label: { type: "string" },
      name: { type: "string" }, description: { type: "string" }, sourceRevision: { type: "integer", minimum: 1 },
      snapshotHash: { type: "string", pattern: "^[0-9a-f]{64}$" }, publishedAt: { type: "string", format: "date-time" },
      current: { type: "boolean" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
    },
  },
  ToolConfigurationChange: {
    type: "object",
    required: ["path", "kind"],
    description: "One structural change to the canonical logical Tool configuration. `path` is an RFC 6901 JSON Pointer. A `/headers/{index}/value` change carries only redacted markers -- header values are never disclosed here in plaintext or as any derived value.",
    properties: {
      path: { type: "string" },
      kind: { type: "string", enum: ["added", "removed", "changed"] },
      before: { description: "Absent for an addition." },
      after: { description: "Absent for a removal." },
    },
  },
  ToolVersionComparison: {
    type: "object",
    required: ["baseVersion", "targetVersion", "changes"],
    properties: {
      baseVersion: { $ref: "#/components/schemas/ToolVersionSummary" },
      targetVersion: { $ref: "#/components/schemas/ToolVersionSummary" },
      changes: { type: "array", items: { $ref: "#/components/schemas/ToolConfigurationChange" } },
    },
  },
  ToolDraftDiff: {
    type: "object",
    required: ["baseVersion", "effectiveRevision", "hasDraft", "changes"],
    properties: {
      baseVersion: { oneOf: [{ $ref: "#/components/schemas/ToolVersionSummary" }, { type: "null" }], description: "Null before the first publication." },
      effectiveRevision: { type: "integer", minimum: 1, description: "The caller's effective revision. Reuse as If-Match when publishing what was reviewed." },
      hasDraft: { type: "boolean" },
      changes: { type: "array", items: { $ref: "#/components/schemas/ToolConfigurationChange" } },
    },
  },
};


// Historical tool JSON deliberately has a stricter shape than the editable Tool response:
// all editor-owned nested `id` fields are removed, the credential slot is fixed to "none",
// and HTTP header plaintext is moved to encrypted immutable rows. Build dedicated snapshot
// components so OpenAPI enforces the same boundary as runtime Zod validation.
const snapshotComponentNames = [
  "ToolDestination", "ToolMessageCondition", "ToolMessage", "ToolSchemaProperty", "ToolSchemaBlock",
  "ToolHandoffDestination", "ToolHandoffConfig", "ToolKnowledgeBase", "ToolQueryConfig",
  "ToolStaticBodyField", "ToolResponseVariable", "ToolResponseAlias",
] as const;
const snapshotNameMap = new Map(snapshotComponentNames.map((name) => [name, `${name}Snapshot`]));
const cloneSnapshotSchema = (value: any): any => {
  if (Array.isArray(value)) return value.map(cloneSnapshotSchema);
  if (!value || typeof value !== "object") return value;
  const cloned: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "id" && value === (value as any).properties) continue;
    cloned[key] = cloneSnapshotSchema(child);
  }
  if (cloned.properties && typeof cloned.properties === "object") delete cloned.properties.id;
  if (typeof cloned.$ref === "string") {
    const original = cloned.$ref.split("/").at(-1);
    const replacement = original ? snapshotNameMap.get(original as any) : undefined;
    if (replacement) cloned.$ref = `#/components/schemas/${replacement}`;
  }
  return cloned;
};
for (const name of snapshotComponentNames) {
  TOOL_SCHEMAS[`${name}Snapshot`] = cloneSnapshotSchema(TOOL_SCHEMAS[name]);
}

TOOL_SCHEMAS.ToolVersionFunctionConfig = {
  type: "object", additionalProperties: false,
  required: ["serverUrl", "requestUrl", "httpMethod", "timeoutSec", "credential", "headers", "staticIps", "encryptedPaths", "staticBodyFields", "responseVariables", "aliases"],
  properties: {
    protocol: { type: "string", enum: ["direct", "tool-call-envelope", "compatible-tool-call-envelope"], description: "Absent on versions published before protocols existed, which are direct." },
    sharedContext: { $ref: "#/components/schemas/ToolSharedContext" }, retryPolicy: { $ref: "#/components/schemas/ToolRetryPolicy" },
    serverUrl: { type: "string", maxLength: 2048 }, requestUrl: { type: "string", maxLength: 2048 },
    httpMethod: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] }, timeoutSec: { type: "integer", minimum: 1, maximum: 300 },
    credential: { type: "string", enum: ["none"], description: "Credential id is stored separately as credentialId on the snapshot." },
    headers: { type: "array", maxItems: 0, description: "Header plaintext is never stored in snapshot JSON.", items: { type: "object" } },
    staticIps: { type: "boolean" }, encryptedPaths: { type: "array", maxItems: 500, items: { type: "string", maxLength: 1000 } },
    staticBodyFields: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolStaticBodyFieldSnapshot" } },
    responseVariables: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseVariableSnapshot" } },
    aliases: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseAliasSnapshot" } },
  },
};

TOOL_SCHEMAS.ToolVersionDocument = {
  type: "object", additionalProperties: false,
  required: ["destinations", "parameters", "voicemail", "dtmf", "sms", "sip", "handoff", "query", "fn", "integration", "messages"],
  properties: {
    destinations: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolDestinationSnapshot" } },
    parameters: { $ref: "#/components/schemas/ToolSchemaBlockSnapshot" },
    voicemail: { $ref: "#/components/schemas/ToolVoicemailConfig" },
    dtmf: { $ref: "#/components/schemas/ToolDtmfConfig" },
    sms: { $ref: "#/components/schemas/ToolSmsConfig" },
    sip: cloneSnapshotSchema(TOOL_SCHEMAS.ToolSipRequestConfig),
    handoff: { $ref: "#/components/schemas/ToolHandoffConfigSnapshot" },
    query: { $ref: "#/components/schemas/ToolQueryConfigSnapshot" },
    fn: { $ref: "#/components/schemas/ToolVersionFunctionConfig" },
    integration: { $ref: "#/components/schemas/ToolIntegrationConfig" },
    messages: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/ToolMessageSnapshot" } },
    rejectionPlan: { $ref: "#/components/schemas/RejectionPlan" },
  },
};

TOOL_SCHEMAS.ToolVersionSnapshot = {
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "name", "apiType", "description", "async", "strict", "credentialId", "document", "headers"],
  properties: {
    schemaVersion: { type: "integer", enum: [1] }, name: { type: "string", maxLength: 120 }, apiType: { $ref: "#/components/schemas/ToolApiType" },
    description: { type: "string", maxLength: 1000 }, async: { type: "boolean" }, strict: { type: "boolean" },
    credentialId: { type: "string", nullable: true, description: "Organization credential reference only; no credential secret is versioned." },
    document: { $ref: "#/components/schemas/ToolVersionDocument" },
    headers: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolVersionHeaderSnapshot" } },
  },
};

TOOL_SCHEMAS.ToolVersionDetail = {
  allOf: [
    { $ref: "#/components/schemas/ToolVersionSummary" },
    { type: "object", required: ["snapshotSchemaVersion", "snapshot"], properties: {
      snapshotSchemaVersion: { type: "integer", enum: [1] }, snapshot: { $ref: "#/components/schemas/ToolVersionSnapshot" },
    } },
  ],
};

// Patch schemas need partial nested shapes. Building them after the shared object above keeps the
// response schema exact while allowing the current editor to send one changed nested field.
const patch = TOOL_SCHEMAS.PatchToolRequest as unknown as { properties: Record<string, unknown> };
patch.properties.voicemail = { type: "object", additionalProperties: false, minProperties: 1, properties: { mode: { type: "string", enum: ["assistant", "custom", "skip"] }, script: { type: "string", maxLength: 8000 }, beepDetection: { type: "boolean" } } };
patch.properties.dtmf = { type: "object", additionalProperties: false, minProperties: 1, properties: { sendViaSipInfo: { type: "boolean" } } };
patch.properties.sms = { type: "object", additionalProperties: false, minProperties: 1, properties: { fromNumber: { type: "string", maxLength: 128 }, toNumber: { type: "string", maxLength: 128 }, messageBody: { type: "string", maxLength: 8000 } } };
patch.properties.sip = { type: "object", additionalProperties: false, minProperties: 1, properties: { verb: { type: "string", enum: ["INFO", "MESSAGE", "NOTIFY"] }, headers: { $ref: "#/components/schemas/ToolSchemaBlock" }, bodyMode: { type: "string", enum: ["raw", "schema"] }, bodyRaw: { type: "string", maxLength: 32000 }, body: { $ref: "#/components/schemas/ToolSchemaBlock" } } };
patch.properties.handoff = { type: "object", additionalProperties: false, minProperties: 1, properties: { destinations: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolHandoffDestination" } } } };
patch.properties.query = { type: "object", additionalProperties: false, minProperties: 1, properties: { knowledgeBases: { type: "array", maxItems: 50, items: { $ref: "#/components/schemas/ToolKnowledgeBase" } } } };
patch.properties.fn = { type: "object", additionalProperties: false, minProperties: 1, properties: { protocol: { type: "string", enum: ["direct", "tool-call-envelope", "compatible-tool-call-envelope"] }, sharedContext: { $ref: "#/components/schemas/ToolSharedContext" }, retryPolicy: { $ref: "#/components/schemas/ToolRetryPolicy" }, serverUrl: { type: "string", maxLength: 2048 }, requestUrl: { type: "string", maxLength: 2048 }, httpMethod: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] }, timeoutSec: { type: "integer", minimum: 1, maximum: 300 }, credential: { type: "string", minLength: 1, maxLength: 100 }, headers: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolHttpHeader" } }, staticIps: { type: "boolean" }, encryptedPaths: { type: "array", maxItems: 500, items: { type: "string", maxLength: 1000 } }, staticBodyFields: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolStaticBodyField" } }, responseVariables: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseVariable" } }, aliases: { type: "array", maxItems: 250, items: { $ref: "#/components/schemas/ToolResponseAlias" } } } };
patch.properties.integration = { type: "object", additionalProperties: false, minProperties: 1, properties: { mcpProtocol: { type: "string", enum: ["shttp", "sse"] }, spreadsheetId: { type: "string", maxLength: 512 }, sheetRange: { type: "string", maxLength: 512 }, calendarId: { type: "string", maxLength: 512 }, timezone: { type: "string", maxLength: 120 }, useCustomerPhone: { type: "boolean" } } };
patch.properties.messages = { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/ToolMessage" } };
patch.properties.rejectionPlan = {
  description: "Replaces the rejection plan whole; null removes it.",
  oneOf: [{ $ref: "#/components/schemas/RejectionPlan" }, { type: "null" }],
};
