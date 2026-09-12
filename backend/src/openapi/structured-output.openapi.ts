const apiKeySecurity = [{ ApiKeyBearer: [] }];
const dashboardSecurity = [{ DashboardSession: [] }];

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});

const rateLimitResponse = errorResponse("Shared API rate limit exceeded. Retry after the server-provided interval.");

const structuredOutputResponse = (description = "Structured Output") => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/StructuredOutput" } } },
});

const dashboardStructuredOutputResponse = (description = "Structured Output") => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/DashboardStructuredOutput" } } },
});

/**
 * `schemaOverride`.
 *
 * Optional here, and absent means false. The reference platform declares it required while
 * documenting that only the literal string `true` has any effect; requiring it would refuse
 * every ordinary rename, so Acalys accepts its absence and honours only the exact value.
 * Recorded as discrepancy D3 in the Structured Outputs ledger.
 */
const schemaOverrideParameter = {
  name: "schemaOverride",
  in: "query",
  required: false,
  schema: { type: "string" },
  description:
    "Set to the exact string `true` to allow changing the schema's top-level type. Any other value, including `1`, `TRUE` and `yes`, leaves the protection in place. A nested schema change never needs it.",
};

const listParameters = [
  { name: "id", in: "query", required: false, schema: { type: "string" }, description: "Return the structured output with this id." },
  { name: "name", in: "query", required: false, schema: { type: "string" }, description: "Return structured outputs whose name matches exactly." },
  { name: "page", in: "query", required: false, schema: { type: "number", minimum: 1, default: 1 } },
  { name: "limit", in: "query", required: false, schema: { type: "number", minimum: 0, maximum: 1000, default: 100 } },
  { name: "sortOrder", in: "query", required: false, schema: { type: "string", enum: ["ASC", "DESC"], default: "DESC" } },
  {
    name: "sortBy",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["createdAt", "duration", "cost"], default: "createdAt" },
    description:
      "Accepted for compatibility. A structured-output DEFINITION has no duration and no cost of its own -- those belong to its RUNS -- so `duration` and `cost` order by `createdAt` rather than inventing an ordering.",
  },
  ...["createdAt", "updatedAt"].flatMap((field) =>
    ["Gt", "Lt", "Ge", "Le"].map((comparator) => ({
      name: `${field}${comparator}`,
      in: "query",
      required: false,
      schema: { type: "string", format: "date-time" },
    })),
  ),
];

const JSON_SCHEMA_DESCRIPTION = [
  "The JSON Schema the extracted value must validate against (draft 2020-12).",
  "",
  "Supported keywords: type, properties, items, prefixItems, required, additionalProperties, title, description, default, examples, enum, const, minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf, minLength, maxLength, pattern, format, minItems, maxItems, uniqueItems, minProperties, maxProperties, allOf, anyOf, oneOf, not, if, then, else.",
  "",
  "Bounded so that a schema cannot exhaust a worker: at most 64 KiB serialized, 12 levels deep, 1000 subschemas, 200 properties per object, 200 enum values, 20 composition branches. A `pattern` must compile under the same linear-time RE2-compatible engine `type: regex` uses.",
].join("\n");

export const STRUCTURED_OUTPUT_SCHEMAS: Record<string, unknown> = {
  ComplianceSettings: {
    type: "object",
    required: ["mode", "updatedAt", "description"],
    properties: {
      mode: { type: "string", enum: ["off", "hipaa"] },
      updatedAt: { type: "string", format: "date-time", nullable: true },
      description: { type: "string", description: "What this mode does, in the platform's own words." },
    },
  },

  StructuredOutputJsonSchema: {
    type: "object",
    description: JSON_SCHEMA_DESCRIPTION,
    properties: {
      type: { type: "string", enum: ["string", "number", "integer", "boolean", "array", "object", "null"] },
      description: { type: "string" },
      properties: { type: "object", additionalProperties: { $ref: "#/components/schemas/StructuredOutputJsonSchema" } },
      items: { $ref: "#/components/schemas/StructuredOutputJsonSchema" },
      required: { type: "array", items: { type: "string" } },
      enum: { type: "array", items: {} },
      const: {},
      pattern: { type: "string" },
      format: {
        type: "string",
        enum: ["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid", "uri"],
      },
    },
    additionalProperties: true,
  },

  StructuredOutputCondition: {
    description:
      "One gate on whether this output runs. Every condition must pass (AND). A condition that does not pass means the output is SKIPPED, which is reported separately from a failure and costs nothing.",
    oneOf: [
      { $ref: "#/components/schemas/MinMessagesCondition" },
      { $ref: "#/components/schemas/MinCallDurationCondition" },
      { $ref: "#/components/schemas/EndedReasonCondition" },
    ],
  },
  MinMessagesCondition: {
    type: "object",
    required: ["type", "count"],
    properties: {
      type: { type: "string", enum: ["minMessages"] },
      count: {
        type: "number",
        minimum: 0,
        description:
          "Minimum conversation messages. 0 removes Acalys' runtime default minimum (1 message), so the output runs even on an empty conversation.",
      },
    },
  },
  MinCallDurationCondition: {
    type: "object",
    required: ["type", "seconds"],
    properties: {
      type: { type: "string", enum: ["minCallDuration"] },
      seconds: {
        type: "number",
        minimum: 0,
        description: "Minimum call duration in seconds. When a Call carries no timestamps, this check passes rather than blocking.",
      },
    },
  },
  EndedReasonCondition: {
    type: "object",
    required: ["type", "operator", "values"],
    properties: {
      type: { type: "string", enum: ["endedReason"] },
      operator: { type: "string", enum: ["oneOf", "notOneOf"] },
      values: {
        type: "array",
        minItems: 1,
        items: { type: "string" },
        description: "Compared against the Call's endedReason. Any string is accepted, so a new ended reason never breaks a saved configuration.",
      },
    },
  },

  StructuredOutputComplianceOverride: {
    type: "object",
    description:
      "Storage behaviour for this output's results while the organization is in compliance mode. This controls STORAGE only and is not a compliance certification.",
    properties: {
      forceStoreOnHipaaEnabled: {
        type: "boolean",
        description:
          "Store this output's results even while compliance mode is on. Enable only for outputs that extract no sensitive data: with it off (the default) the result is computed and delivered but never persisted.",
      },
    },
  },

  StructuredOutputModel: {
    type: "object",
    required: ["provider"],
    description: [
      "The model that extracts this output. Omit it to use the Acalys managed default extraction model with default prompts.",
      "",
      "`messages` replaces the default prompts and supports Liquid templating. When supplied, the messages must reference the conversation (`{{transcript}}` or `{{messages}}`) AND the output (`{{structuredOutput}}`, `{{structuredOutput.name}}`, `{{structuredOutput.description}}` or `{{structuredOutput.schema}}`); both are checked when the definition is saved rather than discovered as an empty extraction later.",
      "",
      "A provider this deployment cannot execute is REFUSED at save time rather than accepted and silently mapped onto another one.",
    ].join("\n"),
    properties: {
      provider: { type: "string", enum: ["openai", "anthropic", "anthropic-bedrock", "google", "custom-llm"] },
      model: {
        type: "string",
        maxLength: 100,
        description:
          "Optional, which is a deliberate superset of the reference platform's required field. Omit it to use this deployment's default extraction model for the chosen provider, resolved at execution time and recorded on the run -- so naming only a provider never causes Acalys to report a model that did not run.",
      },
      temperature: { type: "number", minimum: 0, maximum: 2 },
      maxTokens: { type: "number", minimum: 50, maximum: 10000 },
      messages: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          required: ["role", "content"],
          properties: {
            role: { type: "string", enum: ["system", "user", "assistant", "tool", "function"] },
            content: { type: "string", nullable: true },
          },
        },
      },
    },
  },

  StructuredOutput: {
    type: "object",
    required: ["id", "orgId", "createdAt", "updatedAt", "name", "type", "schema", "conditions", "assistantIds"],
    properties: {
      id: { type: "string" },
      orgId: { type: "string" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
      name: { type: "string", minLength: 1, maxLength: 40 },
      description: { type: "string", maxLength: 4000 },
      type: {
        type: "string",
        enum: ["ai", "regex"],
        description: "`ai` extracts with a language model. `regex` matches an RE2 pattern against the transcript and makes no model call, so it incurs no model cost.",
      },
      schema: { $ref: "#/components/schemas/StructuredOutputJsonSchema" },
      regex: {
        type: "string",
        minLength: 1,
        maxLength: 1000,
        description: [
          "RE2-compatible pattern, as a raw pattern (`\\d+`) or a literal (`/\\d+/gi`). Flags i, m, s and g are supported.",
          "Lookahead, lookbehind and backreferences are refused: they are what make linear-time matching impossible, and a customer pattern runs against transcripts on a shared worker.",
          "The result follows the schema's type -- boolean: whether it matched; string: the first match or first capture group; number/integer: the first match parsed; array: every match.",
        ].join(" "),
      },
      model: { $ref: "#/components/schemas/StructuredOutputModel" },
      compliancePlan: { $ref: "#/components/schemas/StructuredOutputComplianceOverride" },
      conditions: { type: "array", items: { $ref: "#/components/schemas/StructuredOutputCondition" } },
      assistantIds: {
        type: "array",
        items: { type: "string" },
        description:
          "Assistants this output runs for. The same relationship as `assistant.artifactPlan.structuredOutputIds`, read from the same rows. For a dashboard caller this reflects their own unpublished draft; for an API key it is the shared live selection.",
      },
    },
  },

  DashboardStructuredOutput: {
    allOf: [
      { $ref: "#/components/schemas/StructuredOutput" },
      {
        type: "object",
        required: ["publishedAssistantIds", "hasUnpublishedAssistantChanges", "revision"],
        properties: {
          publishedAssistantIds: {
            type: "array",
            items: { type: "string" },
            description: "The shared selection every other client sees. Differs from `assistantIds` while the caller has unpublished draft attachment changes.",
          },
          hasUnpublishedAssistantChanges: { type: "boolean" },
          revision: { type: "number", description: "Optimistic-concurrency revision, also served as the ETag." },
        },
      },
    ],
  },

  CreateStructuredOutputDto: {
    type: "object",
    required: ["name", "schema"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 40 },
      schema: { $ref: "#/components/schemas/StructuredOutputJsonSchema" },
      description: { type: "string", maxLength: 4000 },
      type: { type: "string", enum: ["ai", "regex"], default: "ai" },
      regex: { type: "string", minLength: 1, maxLength: 1000 },
      model: { $ref: "#/components/schemas/StructuredOutputModel" },
      compliancePlan: { $ref: "#/components/schemas/StructuredOutputComplianceOverride" },
      conditions: {
        type: "array",
        nullable: true,
        items: { $ref: "#/components/schemas/StructuredOutputCondition" },
        description: "Omitted or `[]` means no user-defined gate. `null` clears a previously saved gate.",
      },
      assistantIds: { type: "array", items: { type: "string" }, maxItems: 100 },
      workflowIds: {
        type: "array",
        items: { type: "string" },
        description:
          "Accepted as an empty array only. This deployment has no Workflow execution domain, so a non-empty value is REFUSED with STRUCTURED_OUTPUT_WORKFLOWS_UNSUPPORTED rather than stored and never run.",
      },
    },
  },

  UpdateStructuredOutputDto: {
    type: "object",
    description: "Every field optional; at least one required. Omitted fields keep their stored value.",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 40 },
      schema: { $ref: "#/components/schemas/StructuredOutputJsonSchema" },
      description: { type: "string", maxLength: 4000 },
      type: { type: "string", enum: ["ai", "regex"] },
      regex: { type: "string", minLength: 1, maxLength: 1000 },
      model: { $ref: "#/components/schemas/StructuredOutputModel", nullable: true },
      compliancePlan: { $ref: "#/components/schemas/StructuredOutputComplianceOverride" },
      conditions: { type: "array", nullable: true, items: { $ref: "#/components/schemas/StructuredOutputCondition" } },
      assistantIds: { type: "array", items: { type: "string" }, maxItems: 100 },
      workflowIds: { type: "array", items: { type: "string" } },
    },
  },

  StructuredOutputPaginationMeta: {
    type: "object",
    required: ["itemsPerPage", "totalItems", "currentPage", "totalPages", "hasNextPage", "sortOrder"],
    properties: {
      itemsPerPage: { type: "number" },
      totalItems: { type: "number" },
      currentPage: { type: "number" },
      totalPages: { type: "number" },
      hasNextPage: { type: "boolean" },
      sortOrder: { type: "string", enum: ["ASC", "DESC"] },
    },
  },

  StructuredOutputRunDto: {
    type: "object",
    required: ["callIds"],
    properties: {
      previewEnabled: {
        type: "boolean",
        default: false,
        description: "True executes immediately, returns the result and does NOT update the call artifact.",
      },
      structuredOutputId: { type: "string", description: "A saved definition. Provide this or `structuredOutput`, never both." },
      structuredOutput: { $ref: "#/components/schemas/InlineStructuredOutput" },
      callIds: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: { type: "string" },
        description: "Exactly one when previewEnabled is true; up to 100 otherwise. Duplicates are refused rather than charged for twice.",
      },
    },
  },
  StructuredOutputPreviewResponse: {
    type: "object",
    description: "The extracted value keyed by structured output id, plus `skipped` for outputs their conditions gated.",
    properties: {
      skipped: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["name", "unmetCondition"],
          properties: {
            name: { type: "string" },
            unmetCondition: { $ref: "#/components/schemas/StructuredOutputCondition" },
          },
        },
      },
    },
    additionalProperties: {
      type: "object",
      required: ["name", "result"],
      properties: { name: { type: "string" }, result: {} },
    },
  },
  StructuredOutputRerunResponse: {
    type: "object",
    required: ["message", "rerunId", "scheduledRunCount"],
    properties: {
      message: { type: "string" },
      rerunId: { type: "string", description: "Correlates this batch in the caller's own logs." },
      scheduledRunCount: { type: "number", description: "How many runs were scheduled." },
    },
  },
  StructuredOutputPaginatedResponse: {
    type: "object",
    required: ["results", "metadata"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/StructuredOutput" } },
      metadata: { $ref: "#/components/schemas/StructuredOutputPaginationMeta" },
    },
  },

  DashboardStructuredOutputPaginatedResponse: {
    type: "object",
    required: ["results", "metadata"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/DashboardStructuredOutput" } },
      metadata: { $ref: "#/components/schemas/StructuredOutputPaginationMeta" },
    },
  },
};


const runRequestSchema = { $ref: "#/components/schemas/StructuredOutputRunDto" };

const runResponses = {
  "200": {
    description: [
      "For a preview: the extracted value, keyed by structured output id (or `inline:<name>` for a transient definition), with a `skipped` map beside it when conditions gated the run.",
      "For a re-run: an acknowledgement. The work is asynchronous -- a hundred calls is a hundred model requests, and holding the connection open across them would tie the caller's timeout to a provider's latency -- so results appear on each call's artifact as they complete.",
    ].join("\n"),
    content: {
      "application/json": {
        schema: {
          oneOf: [
            { title: "StructuredOutputPreviewResponse", $ref: "#/components/schemas/StructuredOutputPreviewResponse" },
            { title: "StructuredOutputRerunResponse", $ref: "#/components/schemas/StructuredOutputRerunResponse" },
          ],
        },
      },
    },
  },
  "404": errorResponse("Structured output or call not found in caller organization"),
  "422": errorResponse("Validation failed, the definition is not executable, or a preview could not extract (failureCode names which)"),
  "429": rateLimitResponse,
};

export const STRUCTURED_OUTPUT_PATHS: Record<string, any> = {
  "/structured-output/run": {
    post: {
      tags: ["Structured Outputs"],
      summary: "Run Structured Output",
      description: [
        "Runs a saved or transient structured output against one or more calls.",
        "",
        "`previewEnabled: true` takes exactly one callId, executes immediately, returns the result and NEVER updates the call artifact. `previewEnabled: false` (the default) takes up to 100 callIds and schedules the work; each call's artifact entry for THAT output is replaced, and its other outputs are untouched.",
        "",
        "A re-run executes the CURRENT saved definition, not the revision the call originally ran -- that is the point of re-running after an edit. The original result stays in the run history.",
      ].join("\n"),
      security: apiKeySecurity,
      requestBody: { required: true, content: { "application/json": { schema: runRequestSchema } } },
      responses: {
        ...runResponses,
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:write or call:read scope missing"),
      },
    },
  },
  "/dashboard/v1/structured-outputs/run": {
    post: {
      tags: ["Dashboard Structured Outputs"],
      summary: "Run Structured Output (dashboard)",
      description: "The editor's Test tab and batch re-runs. Same domain, same executor and same context as the public route -- a preview that ran anything else would not be a test.",
      security: dashboardSecurity,
      requestBody: { required: true, content: { "application/json": { schema: runRequestSchema } } },
      responses: {
        ...runResponses,
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:write or call:read permission missing"),
      },
    },
  },

  "/dashboard/v1/organization/compliance": {
    get: {
      tags: ["Organization Compliance"],
      summary: "Get the organization's storage policy",
      security: dashboardSecurity,
      responses: {
        "200": {
          description: "The current compliance mode and what it means.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ComplianceSettings" } } },
        },
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("org:read permission missing"),
        "429": rateLimitResponse,
      },
    },
    patch: {
      tags: ["Organization Compliance"],
      summary: "Set the organization's storage policy",
      description: [
        "Compliance mode controls STORAGE BEHAVIOUR and is not a compliance certification.",
        "",
        "With `hipaa`, a structured output's extracted value is computed and delivered but never persisted, unless that output sets `compliancePlan.forceStoreOnHipaaEnabled`. It applies to every assistant in the organization; there is no per-assistant setting. Every change is audited.",
      ].join("\n"),
      security: dashboardSecurity,
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["mode"],
              properties: { mode: { type: "string", enum: ["off", "hipaa"] } },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Updated",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ComplianceSettings" } } },
        },
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("org:write permission missing"),
        "422": errorResponse("Unknown compliance mode"),
        "429": rateLimitResponse,
      },
    },
  },

  "/structured-output": {
    get: {
      tags: ["Structured Outputs"],
      summary: "List Structured Outputs",
      security: apiKeySecurity,
      parameters: listParameters,
      responses: {
        "200": {
          description: "Structured outputs for the authenticated organization.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/StructuredOutputPaginatedResponse" } } },
        },
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:read scope missing"),
        "429": rateLimitResponse,
      },
    },
    post: {
      tags: ["Structured Outputs"],
      summary: "Create Structured Output",
      description:
        "Creates a definition and mints its first immutable revision. A Call pins the revision it was admitted against, so editing this definition later never changes how an already-completed Call is explained.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/CreateStructuredOutputDto" } } },
      },
      responses: {
        "201": structuredOutputResponse("Created"),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:write scope missing"),
        "409": errorResponse("Idempotency-Key reused with a different request"),
        "422": errorResponse("Validation failed, or the definition is not executable (unsupported model provider, unsafe regex, workflowIds)"),
        "429": rateLimitResponse,
      },
    },
  },

  "/structured-output/{id}": {
    get: {
      tags: ["Structured Outputs"],
      summary: "Get Structured Output",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": structuredOutputResponse(),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:read scope missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
    patch: {
      tags: ["Structured Outputs"],
      summary: "Update Structured Output",
      description:
        "Changing the executable definition mints a new immutable revision. Calls already admitted keep running the revision they pinned.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, schemaOverrideParameter],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateStructuredOutputDto" } } },
      },
      responses: {
        "200": structuredOutputResponse("Updated"),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:write scope missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "409": errorResponse("Top-level schema type change refused without ?schemaOverride=true"),
        "422": errorResponse("Validation failed, or the merged definition is not executable"),
        "429": rateLimitResponse,
      },
    },
    delete: {
      tags: ["Structured Outputs"],
      summary: "Delete Structured Output",
      description:
        "Returns the deleted definition. Deletion is soft: historical Call results keep resolving their name and meaning through the immutable revision they pinned, and the definition is detached from every assistant in the same transaction.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": structuredOutputResponse("Deleted"),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("structured_output:write scope missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
  },

  "/dashboard/v1/structured-outputs": {
    get: {
      tags: ["Dashboard Structured Outputs"],
      summary: "List Structured Outputs (dashboard)",
      description: "The same domain as the public route, plus the caller's own unpublished draft attachment state.",
      security: dashboardSecurity,
      parameters: listParameters,
      responses: {
        "200": {
          description: "Structured outputs for the authenticated organization.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/DashboardStructuredOutputPaginatedResponse" } } },
        },
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:read permission missing"),
        "429": rateLimitResponse,
      },
    },
    post: {
      tags: ["Dashboard Structured Outputs"],
      summary: "Create Structured Output (dashboard)",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/CreateStructuredOutputDto" } } },
      },
      responses: {
        "201": dashboardStructuredOutputResponse("Created"),
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:write permission missing"),
        "409": errorResponse("Idempotency-Key reused with a different request"),
        "422": errorResponse("Validation failed, or the definition is not executable"),
        "429": rateLimitResponse,
      },
    },
  },

  "/dashboard/v1/structured-outputs/{id}": {
    get: {
      tags: ["Dashboard Structured Outputs"],
      summary: "Get Structured Output (dashboard)",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": dashboardStructuredOutputResponse(),
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:read permission missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
    patch: {
      tags: ["Dashboard Structured Outputs"],
      summary: "Update Structured Output (dashboard)",
      security: dashboardSecurity,
      parameters: [
        { $ref: "#/components/parameters/ResourceId" },
        schemaOverrideParameter,
        { $ref: "#/components/parameters/IfMatch" },
      ],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateStructuredOutputDto" } } },
      },
      responses: {
        "200": dashboardStructuredOutputResponse("Updated"),
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:write permission missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "409": errorResponse("Top-level schema type change refused without ?schemaOverride=true"),
        "412": errorResponse("If-Match revision is stale"),
        "422": errorResponse("Validation failed, or the merged definition is not executable"),
        "429": rateLimitResponse,
      },
    },
    delete: {
      tags: ["Dashboard Structured Outputs"],
      summary: "Delete Structured Output (dashboard)",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }],
      responses: {
        "204": { description: "Deleted" },
        "401": errorResponse("Session missing or invalid"),
        "403": errorResponse("structured_output:write permission missing"),
        "404": errorResponse("Structured output not found in caller organization"),
        "412": errorResponse("If-Match revision is stale"),
        "429": rateLimitResponse,
      },
    },
  },
};
