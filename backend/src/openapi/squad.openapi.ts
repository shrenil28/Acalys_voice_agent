const dashboardSecurity = [{ DashboardSession: [] }];
const apiKeySecurity = [{ ApiKeyBearer: [] }];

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

const squadResponse = (description = "Squad") => ({
  description,
  headers: etagHeader,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Squad" } } },
});

const ifMatch = {
  name: "If-Match",
  in: "header",
  required: false,
  description:
    "The ETag last read for this Squad. When present the write is rejected with 412 if the Squad changed in between, so a canvas save can never silently overwrite another editor's graph.",
  schema: { type: "string", example: '"7"' },
};

export const SQUAD_PATHS: Record<string, any> = {
  "/squad": {
    get: {
      tags: ["Public Squads"], summary: "List Squads", security: apiKeySecurity,
      parameters: [
        { name: "idAny", in: "query", required: false, schema: { type: "array", maxItems: 1000, items: { type: "string" } } },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 0, maximum: 1000, default: 100 } },
        ...["createdAtGt", "createdAtLt", "createdAtGe", "createdAtLe", "updatedAtGt", "updatedAtLt", "updatedAtGe", "updatedAtLe"]
          .map((name) => ({ name, in: "query", required: false, schema: { type: "string", format: "date-time" } })),
      ],
      responses: {
        "200": { description: "Retrieved", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/PublicSquad" } } } } },
        "401": errorResponse("API key missing or invalid"), "403": errorResponse("Missing squad:read"), "422": errorResponse("Invalid query parameters"),
      },
    },
    post: {
      tags: ["Public Squads"], summary: "Create Squad", security: apiKeySecurity,
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquadWrite" } } } },
      responses: {
        "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquad" } } } },
        "401": errorResponse("API key missing or invalid"), "403": errorResponse("Missing squad:write"), "422": errorResponse("Validation failed"),
      },
    },
  },
  "/squad/{id}": {
    get: {
      tags: ["Public Squads"], summary: "Get Squad", security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: { "200": { description: "Retrieved", content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquad" } } } }, "401": errorResponse("API key missing or invalid"), "403": errorResponse("Missing squad:read"), "404": errorResponse("Squad not found") },
    },
    patch: {
      tags: ["Public Squads"], summary: "Update Squad", security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquadWrite" } } } },
      responses: { "200": { description: "Updated", content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquad" } } } }, "401": errorResponse("API key missing or invalid"), "403": errorResponse("Missing squad:write"), "404": errorResponse("Squad not found"), "422": errorResponse("Validation failed") },
    },
    delete: {
      tags: ["Public Squads"], summary: "Delete Squad", security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: { "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/PublicSquad" } } } }, "401": errorResponse("API key missing or invalid"), "403": errorResponse("Missing squad:write"), "404": errorResponse("Squad not found") },
    },
  },
  "/dashboard/v1/squads": {
    get: {
      tags: ["Squads"],
      summary: "List Squads in the caller organization",
      description:
        "Keyset-paginated. The organization comes from the authenticated principal, so a Squad belonging to another organization is not merely hidden -- it cannot be addressed. `x-next-cursor`, `x-has-more` and `x-total-count` carry the pagination state.",
      security: dashboardSecurity,
      parameters: [
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 25 } },
        { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 500 } },
        { name: "search", in: "query", required: false, description: "Case-insensitive match on Squad name.", schema: { type: "string", maxLength: 120 } },
      ],
      responses: {
        "200": {
          description: "Squads",
          headers: {
            "x-next-cursor": { description: "Cursor for the next page; absent on the last page.", schema: { type: "string" } },
            "x-has-more": { schema: { type: "string", enum: ["true", "false"] } },
            "x-total-count": { schema: { type: "string" } },
          },
          content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Squad" } } } },
        },
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:read"),
        "422": errorResponse("Invalid query parameters"),
      },
    },
    post: {
      tags: ["Squads"],
      summary: "Create a Squad with its full composition",
      description:
        "A Squad is created complete: at least one member, and an `entryMemberName` naming one of them. There is no memberless intermediate state, because a Squad whose entry member is not one of its members would start a Call on an Assistant outside the Squad -- which the database refuses through a deferred constraint trigger.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/CreateSquadRequest" } } },
      },
      responses: {
        "201": squadResponse("Created"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:write"),
        "409": errorResponse("Idempotency key was reused with different request data"),
        "422": errorResponse("Validation failed, including cross-member rules: duplicate member names, a handoff naming a member that does not exist, a member handing off to itself, or an entry member absent from the composition"),
      },
    },
  },

  "/dashboard/v1/squads/{id}": {
    get: {
      tags: ["Squads"],
      summary: "Get one Squad with its composition",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": squadResponse(),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:read"),
        "404": errorResponse("No such Squad in the caller organization"),
      },
    },
    patch: {
      tags: ["Squads"],
      summary: "Update Squad-level fields",
      description:
        "Name, entry member, squad-wide overrides and variables. Composition is deliberately not editable here -- it has its own endpoint, because a partial update cannot express member deletion.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, ifMatch],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/PatchSquadRequest" } } },
      },
      responses: {
        "200": squadResponse("Updated"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:write"),
        "404": errorResponse("No such Squad in the caller organization"),
        "412": errorResponse("If-Match did not match the current revision"),
        "422": errorResponse("Validation failed, or entryMemberName does not name a current member"),
      },
    },
    delete: {
      tags: ["Squads"],
      summary: "Soft-delete a Squad",
      description:
        "The row is retained so historical Calls that targeted this Squad stay queryable and keep their target identity. A deleted Squad can no longer start new Calls.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, ifMatch],
      responses: {
        "204": { description: "Deleted" },
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:write"),
        "404": errorResponse("No such Squad in the caller organization"),
        "412": errorResponse("If-Match did not match the current revision"),
      },
    },
  },

  "/dashboard/v1/squads/{id}/composition": {
    put: {
      tags: ["Squads"],
      summary: "Replace the whole composition",
      description:
        "The canvas save. PUT rather than PATCH because the editor holds the entire graph: a member absent from the body is a member the user deleted, which PATCH semantics could not distinguish from one they simply did not mention. The replacement is atomic and serialized per Squad by advisory lock, so two concurrent saves cannot interleave into a graph that is half of each.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, ifMatch],
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/ReplaceSquadCompositionRequest" } } },
      },
      responses: {
        "200": squadResponse("Composition replaced"),
        "401": errorResponse("Dashboard session missing or expired"),
        "403": errorResponse("Missing squad:write"),
        "404": errorResponse("No such Squad in the caller organization"),
        "412": errorResponse("If-Match did not match the current revision"),
        "422": errorResponse("Validation failed, including cross-member rules"),
      },
    },
  },
};

/**
 * Free-form provider configuration.
 *
 * Left open because provider settings differ per provider and belong to the adapter, not the
 * control plane -- but the prototype keys are refused outright rather than sanitized later.
 */
const jsonObject = (description: string) => ({
  type: "object",
  additionalProperties: true,
  description: `${description} Keys \`__proto__\`, \`constructor\` and \`prototype\` are rejected.`,
});

export const SQUAD_SCHEMAS: Record<string, any> = {
  PublicSquadMemberWrite: {
    type: "object", required: ["assistantId"], additionalProperties: false,
    properties: { assistantId: { type: "string", minLength: 1, maxLength: 160 }, assistantOverrides: jsonObject("Overrides applied to this member.") },
  },
  PublicSquadWrite: {
    type: "object", required: ["members"], additionalProperties: false,
    description: "Lossless saved-Assistant subset of the verified public contract. Accepts either global override spelling, but not both.",
    properties: {
      members: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/PublicSquadMemberWrite" } },
      name: { type: "string", minLength: 1, maxLength: 120 },
      membersOverrides: jsonObject("Canonical global member overrides."),
      memberOverrides: jsonObject("Accepted compatibility alias; responses use membersOverrides."),
    },
  },
  PublicSquad: {
    type: "object", required: ["members", "id", "orgId", "createdAt", "updatedAt", "name", "membersOverrides"],
    properties: {
      members: { type: "array", items: { type: "object", additionalProperties: true } },
      id: { type: "string" }, orgId: { type: "string" },
      createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
      name: { type: "string" }, membersOverrides: { type: "object", additionalProperties: true },
    },
  },
  SquadVariable: {
    type: "object",
    required: ["name"],
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      value: { type: "string", maxLength: 4000, default: "" },
    },
  },

  HandoffMessageVariant: {
    type: "object",
    additionalProperties: false,
    description:
      "One phrasing of a phase message. `contentMode` is three-way on purpose: an empty custom string is unfinished work, while `none` is a decision that nothing should be spoken -- collapsing them would turn one into the other on a live call.",
    properties: {
      contentMode: { type: "string", enum: ["default", "none", "custom"], default: "default" },
      content: { type: "string", maxLength: 4000, default: "" },
      blocking: { type: "boolean", default: false, description: "Hold the transfer until the line finishes. Accepted only on request-start; the transfer has already happened by every later phase." },
    },
  },
  HandoffMessage: {
    type: "object",
    required: ["type", "variants"],
    additionalProperties: false,
    description:
      "What the caller hears at one phase of a handoff. A phase carries a LIST of phrasings so a caller transferred twice does not hear the same sentence verbatim.",
    properties: {
      type: { type: "string", enum: ["request-start", "request-complete", "request-failed", "request-response-delayed"] },
      variants: { type: "array", minItems: 1, maxItems: 20, items: { $ref: "#/components/schemas/HandoffMessageVariant" } },
      timingMilliseconds: { type: "integer", minimum: 0, maximum: 600000, description: "request-response-delayed only." },
    },
  },

  HandoffDestination: {
    oneOf: [
      { $ref: "#/components/schemas/HandoffDestinationMember" },
      { $ref: "#/components/schemas/HandoffDestinationDynamic" },
      { $ref: "#/components/schemas/HandoffDestinationSquad" },
    ],
    discriminator: {
      propertyName: "kind",
      mapping: {
        member: "#/components/schemas/HandoffDestinationMember",
        dynamic: "#/components/schemas/HandoffDestinationDynamic",
        squad: "#/components/schemas/HandoffDestinationSquad",
      },
    },
  },
  HandoffDestinationMember: {
    type: "object",
    required: ["kind", "toMemberName"],
    additionalProperties: false,
    description: "Hand off to another member of this Squad, addressed by name so a transient member is reachable.",
    properties: {
      kind: { type: "string", enum: ["member"] },
      toMemberName: { type: "string", minLength: 1, maxLength: 120 },
      assistantOverrides: jsonObject("Destination-specific Assistant overrides. Liquid strings nested in variableValues remain literal."),
      contextEngineeringPlan: {
        allOf: [{ $ref: "#/components/schemas/ContextEngineeringPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object is an explicit plan, not an absent one.",
      },
      variableExtractionPlan: {
        allOf: [{ $ref: "#/components/schemas/VariableExtractionPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object extracts nothing.",
      },
      condition: { type: "string", maxLength: 4000, default: "" },
      message: { type: "string", maxLength: 4000, default: "" },
    },
  },
  HandoffDestinationDynamic: {
    type: "object",
    required: ["kind", "server"],
    additionalProperties: false,
    description: "Ask a server at call time which member should take over.",
    properties: {
      kind: { type: "string", enum: ["dynamic"] },
      server: jsonObject("Server configuration consulted at call time."),
      parameters: jsonObject("Extra values sent to the dynamic routing server."),
      assistantOverrides: jsonObject("Overrides applied after the routing server selects a member."),
      contextEngineeringPlan: {
        allOf: [{ $ref: "#/components/schemas/ContextEngineeringPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object is an explicit plan, not an absent one.",
      },
      variableExtractionPlan: {
        allOf: [{ $ref: "#/components/schemas/VariableExtractionPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object extracts nothing.",
      },
      condition: { type: "string", maxLength: 4000, default: "" },
      message: { type: "string", maxLength: 4000, default: "" },
    },
  },
  HandoffDestinationSquad: {
    type: "object",
    required: ["kind", "toSquadId"],
    additionalProperties: false,
    description: "Hand off into another Squad, entering at a named member of that Squad.",
    properties: {
      kind: { type: "string", enum: ["squad"] },
      toSquadId: { type: "string", minLength: 1, maxLength: 100 },
      entryMemberName: { type: "string", minLength: 1, maxLength: 120 },
      squadOverrides: jsonObject("Overrides applied across the destination Squad."),
      assistantOverrides: jsonObject("Overrides applied to the destination entry member."),
      contextEngineeringPlan: {
        allOf: [{ $ref: "#/components/schemas/ContextEngineeringPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object is an explicit plan, not an absent one.",
      },
      variableExtractionPlan: {
        allOf: [{ $ref: "#/components/schemas/VariableExtractionPlan" }],
        description: "Overrides the handoff tool's plan for this destination only. Omitted inherits the tool's; an empty object extracts nothing.",
      },
      condition: { type: "string", maxLength: 4000, default: "" },
      message: { type: "string", maxLength: 4000, default: "" },
    },
  },

  HandoffTool: {
    type: "object",
    required: ["name"],
    additionalProperties: false,
    properties: {
      name: {
        type: "string",
        minLength: 1,
        maxLength: 120,
        pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
        description: "Tool-call name. The model emits it verbatim, so it must be a valid function identifier.",
      },
      parameters: { type: "object", additionalProperties: true, description: "JSON Schema for LLM-supplied handoff arguments. The destination selector is routing-only; other arguments enter the shared variable bag." },
      defaultResultMessage: { type: "string", maxLength: 4000, default: "", description: "Spoken when the runtime returns no result of its own." },
      messages: { type: "array", maxItems: 4, items: { $ref: "#/components/schemas/HandoffMessage" }, description: "At most one section per phase." },
      rejectionPlan: { $ref: "#/components/schemas/RejectionPlan" },
      contextEngineeringPlan: { $ref: "#/components/schemas/ContextEngineeringPlan" },
      variableExtractionPlan: { $ref: "#/components/schemas/VariableExtractionPlan" },
      variableAliases: {
        type: "array", maxItems: 100,
        items: {
          type: "object", additionalProperties: false, required: ["name", "expression"],
          properties: {
            name: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_]{0,39}$" },
            expression: { type: "string", maxLength: 4000 },
          },
        },
      },
      destinations: { type: "array", maxItems: 50, items: { $ref: "#/components/schemas/HandoffDestination" } },
    },
  },

  ContextEngineeringPlan: {
    type: "object",
    additionalProperties: false,
    description:
      "What moves with the caller when control passes to another member. A handoff is not a new call -- the caller must not have to repeat themselves -- but carrying the whole transcript into every member defeats the other half of a Squad, which is that each member gets a small context it can be good at. An empty object means carry everything.",
    properties: {
      historyMode: { type: "string", enum: ["full", "none", "last-n", "summary", "user-assistant", "previous-assistant"], default: "full" },
      lastMessageCount: { type: "integer", minimum: 1, maximum: 200, description: "Required by last-n; rejected otherwise." },
      summaryPrompt: { type: "string", maxLength: 4000, description: "Required by summary: how the prior conversation is condensed." },
      includePreviousSystemPrompt: { type: "boolean", default: false },
      variableMode: { type: "string", enum: ["all", "none", "selected"], default: "all" },
      selectedVariables: {
        type: "array",
        maxItems: 200,
        items: { type: "string", minLength: 1, maxLength: 120 },
        description: "Required by selected, and rejected otherwise. Use variableMode \"none\" to carry nothing.",
      },
    },
  },
  VariableExtractionField: {
    type: "object",
    required: ["name"],
    additionalProperties: false,
    description:
      "One extracted value. Composite types describe values that have shape: object carries named fields, array carries the shapes an element may take. A plan may not nest more than 5 levels deep or describe more than 500 values in total.",
    properties: {
      name: {
        type: "string",
        maxLength: 120,
        description:
          "The key the value is stored under. Required and identifier-shaped (^[A-Za-z_][A-Za-z0-9_]*$) at the top level of a plan and inside an object's fields. Array elements are positional, so an item's name is a label only and may be empty.",
      },
      type: { type: "string", enum: ["string", "number", "integer", "boolean", "object", "array"], default: "string" },
      description: { type: "string", maxLength: 2000, default: "", description: "What the model should look for." },
      required: { type: "boolean", default: false },
      enumValues: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 200 }, description: "String fields only." },
      fields: {
        type: "array",
        maxItems: 100,
        items: { $ref: "#/components/schemas/VariableExtractionField" },
        description: "Object fields only: the named properties the value carries. Absent or empty leaves the object unconstrained.",
      },
      items: {
        type: "array",
        maxItems: 100,
        items: { $ref: "#/components/schemas/VariableExtractionField" },
        description: "Array fields only: the shapes an element may take, as ALTERNATIVES rather than positions. One entry means every element looks like that; none means any element.",
      },
    },
  },
  VariableExtractionPlan: {
    type: "object",
    additionalProperties: false,
    description:
      "Structured data pulled out of the conversation and carried across the handoff. Named and typed rather than free-form, because an extraction the control plane never checked is a template variable that renders as undefined mid-call. Names must be unique.",
    properties: {
      fields: { type: "array", maxItems: 200, items: { $ref: "#/components/schemas/VariableExtractionField" } },
    },
  },
  RuntimeCondition: {
    description:
      "A rule the runtime decides for itself, shared by handoff rejection, Tool rejection and conditional messages. `regex` tests message text (case-insensitive) by role and position; `template` is Liquid over the call's variables plus `messages` and `now` and must render exactly \"true\"; `group` combines conditions. Trees nest at most 4 levels.",
    oneOf: [
      {
        type: "object",
        required: ["kind", "pattern"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["regex"] },
          pattern: { type: "string", minLength: 1, maxLength: 1000 },
          role: { type: "string", enum: ["any", "user", "assistant", "system"], default: "any" },
          position: {
            description: "any, first, last, or a message index within that role: 0 is the first, -1 the most recent. An index past the transcript is unmet.",
            oneOf: [
              { type: "string", enum: ["any", "first", "last"] },
              { type: "integer", minimum: -200, maximum: 199 },
            ],
            default: "any",
          },
          negate: { type: "boolean", default: false },
        },
      },
      {
        type: "object",
        required: ["kind", "expression"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["template"] },
          expression: { type: "string", minLength: 1, maxLength: 4000 },
          negate: { type: "boolean", default: false },
        },
      },
      {
        type: "object",
        required: ["kind", "conditions"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["group"] },
          operator: { type: "string", enum: ["and", "or"], default: "and" },
          conditions: { type: "array", minItems: 1, maxItems: 20, items: { $ref: "#/components/schemas/RuntimeCondition" } },
          negate: { type: "boolean", default: false },
        },
      },
    ],
  },
  RejectionPlan: {
    type: "object",
    additionalProperties: false,
    description:
      "When a handoff or a reusable Tool call is refused rather than performed. A refusal is a decision with something to say, not a failure.",
    properties: {
      mode: { type: "string", enum: ["never", "on-condition"], default: "never" },
      conditions: {
        type: "array",
        maxItems: 20,
        items: { $ref: "#/components/schemas/RuntimeCondition" },
        description: "Required (at least one) by on-condition; refused on never.",
      },
      operator: { type: "string", enum: ["and", "or"], default: "and", description: "How the top-level conditions combine." },
      message: { type: "string", maxLength: 4000, default: "", description: "Spoken when the action is refused. Liquid over the call's variables." },
    },
  },

  SquadMemberRequest: {
    type: "object",
    required: ["memberName"],
    additionalProperties: false,
    description: "A member is EITHER a saved Assistant or a transient one defined inline. Both, or neither, is not a member.",
    properties: {
      assistantId: { type: "string", minLength: 1, maxLength: 100, description: "Mutually exclusive with transientAssistant." },
      transientAssistant: jsonObject("An inline Assistant definition. Mutually exclusive with assistantId."),
      memberName: { type: "string", minLength: 1, maxLength: 120, description: "How handoffs address this member. Unique within the Squad." },
      assistantOverrides: jsonObject("Applied to this member only, leaving the saved Assistant untouched."),
      description: { type: "string", maxLength: 4000, default: "" },
      canvasX: { type: "number", default: 0 },
      canvasY: { type: "number", default: 0 },
      handoffTools: { type: "array", maxItems: 50, items: { $ref: "#/components/schemas/HandoffTool" } },
    },
  },

  SquadMember: {
    type: "object",
    required: ["id", "memberName", "assistantOverrides", "description", "canvasX", "canvasY", "handoffTools"],
    properties: {
      id: { type: "string" },
      assistantId: { type: "string", nullable: true },
      transientAssistant: { type: "object", additionalProperties: true, nullable: true },
      memberName: { type: "string" },
      assistantOverrides: { type: "object", additionalProperties: true },
      description: { type: "string" },
      canvasX: { type: "number" },
      canvasY: { type: "number" },
      handoffTools: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "name", "messages", "destinations"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            defaultResultMessage: { type: "string" },
            messages: { type: "array", items: { type: "object", additionalProperties: true } },
            rejectionPlan: { $ref: "#/components/schemas/RejectionPlan" },
            contextEngineeringPlan: { $ref: "#/components/schemas/ContextEngineeringPlan" },
            variableExtractionPlan: { $ref: "#/components/schemas/VariableExtractionPlan" },
            destinations: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "kind"],
                properties: {
                  id: { type: "string" },
                  kind: { type: "string", enum: ["member", "dynamic", "squad"] },
                  toMemberName: { type: "string", nullable: true },
                  toAssistantId: { type: "string", nullable: true },
                  toSquadId: { type: "string", nullable: true },
                  entryMemberName: { type: "string", nullable: true },
                  server: { type: "object", additionalProperties: true, nullable: true },
                  condition: { type: "string" },
                  message: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  },

  Squad: {
    type: "object",
    required: ["id", "name", "entryMemberName", "overrides", "variables", "members", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      entryMemberName: {
        type: "string",
        description: "The member a Call starts at. Exposed as a name rather than an Assistant id because that is how the rest of the graph addresses members, and a transient entry member has no Assistant id.",
      },
      overrides: { type: "object", additionalProperties: true },
      variables: { type: "array", items: { $ref: "#/components/schemas/SquadVariable" } },
      members: { type: "array", items: { $ref: "#/components/schemas/SquadMember" } },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },

  CreateSquadRequest: {
    type: "object",
    required: ["name", "entryMemberName", "members"],
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      entryMemberName: { type: "string", minLength: 1, maxLength: 120 },
      overrides: jsonObject("Provider configuration applied to every member unless the member overrides it."),
      variables: { type: "array", maxItems: 200, items: { $ref: "#/components/schemas/SquadVariable" } },
      members: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/SquadMemberRequest" } },
    },
  },

  PatchSquadRequest: {
    type: "object",
    minProperties: 1,
    additionalProperties: false,
    description: "At least one field must be provided. Composition is replaced through its own endpoint.",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      entryMemberName: { type: "string", minLength: 1, maxLength: 120 },
      overrides: jsonObject("Provider configuration applied to every member unless the member overrides it."),
      variables: { type: "array", maxItems: 200, items: { $ref: "#/components/schemas/SquadVariable" } },
    },
  },

  ReplaceSquadCompositionRequest: {
    type: "object",
    required: ["entryMemberName", "members"],
    additionalProperties: false,
    properties: {
      entryMemberName: { type: "string", minLength: 1, maxLength: 120 },
      members: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/SquadMemberRequest" } },
    },
  },
};
