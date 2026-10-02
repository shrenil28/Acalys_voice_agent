const apiKeySecurity = [{ ApiKeyBearer: [] }];
const dashboardSecurity = [{ DashboardSession: [] }];

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});

const rateLimitResponse = errorResponse("Shared API rate limit exceeded. Retry after the server-provided interval.");

/** The full `Campaign`: create, cancel and archive on V2, and every legacy `/campaign` route. */
const campaignResponse = (description = "Campaign") => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Campaign" } } },
});

/** `CampaignSummary`: the V2 reads. */
const campaignSummaryResponse = (description = "Campaign") => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/CampaignSummary" } } },
});

const campaignListResponse = {
  description: "Campaigns for the authenticated organization.",
  content: { "application/json": { schema: { $ref: "#/components/schemas/CampaignSummaryPaginatedResponse" } } },
};

const legacyCampaignListResponse = {
  description: "Campaigns for the authenticated organization, each in the full Campaign shape.",
  content: { "application/json": { schema: { $ref: "#/components/schemas/CampaignPaginatedResponse" } } },
};

const campaignContactsResponse = {
  description: "One page of the campaign's ordered audience.",
  content: { "application/json": { schema: { $ref: "#/components/schemas/CampaignContactPaginatedResponse" } } },
};

const CAMPAIGN_STATUS_VALUES = ["scheduled", "in-progress", "ended", "cancelled", "archived"];
const CAMPAIGN_CONTACT_STATUS_VALUES = [
  "contact.pending", "contact.dispatched", "contact.completed",
  "contact.failed", "contact.skipped", "contact.predial-failed",
];
const CAMPAIGN_SERVER_MESSAGE_VALUES = [
  "campaign.started", "campaign.cancelled", "campaign.ended", "campaign.archived",
  "campaign.unarchived", "contact.dispatched", "contact.completed", "contact.failed",
  "contact.skipped", "contact.predial-failed", "campaign.job.continued",
];

const includeCountersParameter = {
  name: "includeCounters",
  in: "query",
  required: false,
  schema: { type: "boolean", default: false },
  description:
    "Include contactCounters and callMetrics. These are aggregate queries over the campaign's contacts, batched across the returned page rather than run per campaign, and are opt-in so an ordinary read does not pay for them.",
};

const listParameters = [
  { name: "id", in: "query", required: false, schema: { type: "string" } },
  { name: "status", in: "query", required: false, schema: { type: "string", enum: CAMPAIGN_STATUS_VALUES } },
  includeCountersParameter,
  { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
  { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
  { name: "sortOrder", in: "query", required: false, schema: { type: "string", enum: ["ASC", "DESC"], default: "DESC" } },
  {
    name: "sortBy",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["createdAt", "duration", "cost"], default: "createdAt" },
    description:
      "duration and cost order by the sum of the campaign's Calls' duration and cost. A campaign that has placed no Calls sorts as zero, and id breaks ties so a page boundary never repeats or skips one.",
  },
  ...["createdAtGt", "createdAtLt", "createdAtGe", "createdAtLe",
    "updatedAtGt", "updatedAtLt", "updatedAtGe", "updatedAtLe"].map((name) => ({
    name, in: "query", required: false, schema: { type: "string", format: "date-time" },
  })),
];

const createResponses = {
  "201": {
    ...campaignResponse("Campaign and its complete audience were committed in one transaction."),
    headers: { Location: { description: "Canonical URL of the created Campaign.", schema: { type: "string" } } },
  },
  "401": errorResponse("API key missing or invalid"),
  "403": errorResponse("campaign:write scope missing"),
  "404": errorResponse("Assistant, Squad, Phone Number or source Campaign not found in caller organization"),
  "409": errorResponse("Idempotency-Key reused with a different payload, a referenced Phone Number cannot place calls, or the target cannot run (RUNTIME_PIPELINE_UNSUPPORTED)"),
  "422": errorResponse("Invalid Campaign, unsupported Workflow target, or maxConcurrency above the organization limit"),
  "429": rateLimitResponse,
};

export const CAMPAIGN_PATHS: Record<string, any> = {
  "/v2/campaign": {
    get: {
      tags: ["Campaigns"],
      summary: "List Campaigns for the authenticated organization",
      security: apiKeySecurity,
      parameters: listParameters,
      responses: {
        "200": campaignListResponse,
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("campaign:read scope missing"),
        "422": errorResponse("Malformed Campaign list query"),
        "429": rateLimitResponse,
      },
    },
    post: {
      tags: ["Campaigns"],
      summary: "Create an immutable outbound Campaign and its complete audience",
      description:
        "The Campaign, every contact and the execution intent are committed in ONE transaction: there is no draft and no partially-created campaign. Configuration is fixed afterwards -- caller, audience, phone-number mode, schedule, concurrency, overrides, server configuration and predialPlan cannot be edited, and the database enforces that as well as the API. To change anything, duplicate into a new Campaign.\n\nA Campaign creates ordinary Acalys Calls, exactly one per eligible contact, through the same admission path POST /call uses. It does not eagerly create a Call per contact at launch.\n\nSupply an Idempotency-Key. This request can become ten thousand phone calls, and the audience participates in the request hash, so a retry of the same payload replays the same Campaign while a changed audience is refused as a conflict.\n\nExactly one of assistantId, squadId or workflowId. workflowId is refused with CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE. The field remains accepted by the schema for compatibility with generated clients that still carry it, but Workflows are retired and Acalys has no Workflow execution; accepting one would create a campaign that could never dial.\n\nA campaign that starts immediately is refused with RUNTIME_PIPELINE_UNSUPPORTED when its Assistant (or a Squad's entry member) cannot run -- the same judgment Call admission makes, asked once instead of once per contact. A scheduled campaign is judged when its contacts dispatch.\n\nThe response is the full Campaign, including its audience.\n\nphoneNumberId (with customers) and dialPlan are mutually exclusive. The 10,000-contact ceiling is counted across the whole campaign, not per dial-plan entry.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCampaignRequest" } } } },
      responses: createResponses,
    },
  },
  "/v2/campaign/{id}": {
    get: {
      tags: ["Campaigns"],
      summary: "Get a Campaign",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, includeCountersParameter],
      responses: {
        "200": campaignSummaryResponse(),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("campaign:read scope missing"),
        "404": errorResponse("Campaign not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
    patch: {
      tags: ["Campaigns"],
      summary: "Cancel a Campaign (status-only)",
      description:
        "Campaign configuration is immutable after creation, so this performs cancellation and nothing else. Configuration fields are REFUSED rather than ignored, because ignoring them would return 200 for an edit that never happened.\n\nCancellation is final and deliberately narrow. Contacts that have not crossed the Call-creation boundary will never produce a Call. Calls already placed CONTINUE -- cancelling a campaign is a statement about future dialing, not an instruction to hang up on people mid-conversation.\n\nstatus accepts 'cancelled', and 'ended' as the documented V1 alias for the same operation.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateCampaignRequest" } } } },
      responses: {
        "200": campaignResponse("Campaign cancelled. Idempotent: cancelling an already-cancelled Campaign succeeds."),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("campaign:write scope missing"),
        "404": errorResponse("Campaign not found in caller organization"),
        "409": errorResponse("Campaign is archived, or already ended and cannot be cancelled"),
        "422": errorResponse("A configuration field was supplied, or status is not a cancellation"),
        "429": rateLimitResponse,
      },
    },
    delete: {
      tags: ["Campaigns"],
      summary: "Archive a Campaign (soft; nothing is deleted)",
      description:
        "Archiving preserves contacts, Call links, lifecycle history, events and the data metrics are computed from. A campaign is the record of real phone calls, and tidying a list must not destroy the evidence of what was said to whom.\n\nAn active Campaign is cancelled first, in the same transaction, so there is no instant in which a Campaign is archived and still dispatching. Archive is final: there is no unarchive operation.",
      security: apiKeySecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "200": campaignResponse("Campaign archived. Idempotent."),
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("campaign:write scope missing"),
        "404": errorResponse("Campaign not found in caller organization"),
        "429": rateLimitResponse,
      },
    },
  },
  "/v2/campaign/{id}/contacts": {
    get: {
      tags: ["Campaigns"],
      summary: "List a Campaign's contacts",
      description:
        "Ordered by position -- the audience/upload order, which is also dial order -- by default. sortBy=status orders by the contact lifecycle (pending, dispatched, completed, failed, skipped, predial-failed) rather than alphabetically.\n\nA contact that never produced a Call carries no Call details. Skipped and pre-dial-failed contacts never have one, which the database guarantees rather than the presenter merely omitting.",
      security: apiKeySecurity,
      parameters: [
        { $ref: "#/components/parameters/ResourceId" },
        {
          name: "status", in: "query", required: false,
          schema: { type: "array", items: { type: "string", enum: CAMPAIGN_CONTACT_STATUS_VALUES } },
          style: "form", explode: true,
          description: "Pass once or repeat to filter on any of the given statuses.",
        },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 50 } },
        {
          name: "sortBy", in: "query", required: false,
          schema: { type: "string", enum: ["position", "status"], default: "position" },
          description: "Only columns on the contact are sortable. Call-level values such as cost or duration are attached after this query, so sorting by them would reorder only the current page.",
        },
        { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
      ],
      responses: {
        "200": campaignContactsResponse,
        "401": errorResponse("API key missing or invalid"),
        "403": errorResponse("campaign:read scope missing"),
        "404": errorResponse("Campaign not found in caller organization"),
        "422": errorResponse("Malformed contacts query"),
        "429": rateLimitResponse,
      },
    },
  },

  "/dashboard/v1/campaigns": {
    get: {
      tags: ["Dashboard Campaigns"],
      summary: "List organization Campaigns",
      description: "The same domain service the public V2 route uses. One Campaign implementation, two presentations.",
      security: dashboardSecurity,
      parameters: listParameters,
      responses: {
        "200": campaignListResponse,
        "401": errorResponse("Session missing or expired"),
        "403": errorResponse("campaign:read permission missing"),
        "422": errorResponse("Malformed Campaign list query"),
      },
    },
    post: {
      tags: ["Dashboard Campaigns"],
      summary: "Create a Campaign from the dashboard",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCampaignRequest" } } } },
      responses: {
        ...createResponses,
        "401": errorResponse("Session missing or expired"),
        "403": errorResponse("campaign:write permission missing"),
      },
    },
  },
  "/dashboard/v1/campaigns/{id}": {
    get: {
      tags: ["Dashboard Campaigns"], summary: "Get a Campaign", security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }, includeCountersParameter],
      responses: {
        "200": campaignResponse(),
        "401": errorResponse("Session missing or expired"),
        "404": errorResponse("Campaign not found in caller organization"),
      },
    },
  },
  "/dashboard/v1/campaigns/{id}/contacts": {
    get: {
      tags: ["Dashboard Campaigns"], summary: "List a Campaign's contacts", security: dashboardSecurity,
      parameters: [
        { $ref: "#/components/parameters/ResourceId" },
        {
          name: "status", in: "query", required: false,
          schema: { type: "array", items: { type: "string", enum: CAMPAIGN_CONTACT_STATUS_VALUES } },
          style: "form", explode: true,
        },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 50 } },
        { name: "sortBy", in: "query", required: false, schema: { type: "string", enum: ["position", "status"], default: "position" } },
        { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
      ],
      responses: {
        "200": campaignContactsResponse,
        "401": errorResponse("Session missing or expired"),
        "404": errorResponse("Campaign not found in caller organization"),
      },
    },
  },
  "/dashboard/v1/campaigns/{id}/cancel": {
    post: {
      tags: ["Dashboard Campaigns"],
      summary: "Cancel a Campaign",
      description: "The dashboard's explicit verb for the operation public V2 expresses as a status-only PATCH. Same domain call, same guarantees.",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "201": campaignResponse("Campaign cancelled. Idempotent."),
        "401": errorResponse("Session missing or expired"),
        "403": errorResponse("campaign:write permission missing"),
        "404": errorResponse("Campaign not found in caller organization"),
        "409": errorResponse("Campaign cannot be cancelled from its current status"),
      },
    },
  },
  "/dashboard/v1/campaigns/{id}/archive": {
    post: {
      tags: ["Dashboard Campaigns"],
      summary: "Archive a Campaign",
      security: dashboardSecurity,
      parameters: [{ $ref: "#/components/parameters/ResourceId" }],
      responses: {
        "201": campaignResponse("Campaign archived. Idempotent; history is preserved."),
        "401": errorResponse("Session missing or expired"),
        "403": errorResponse("campaign:write permission missing"),
        "404": errorResponse("Campaign not found in caller organization"),
      },
    },
  },
};

const campaignCustomer = {
  type: "object",
  additionalProperties: false,
  description: "A destination and the personalization that goes with it. Requires number or sipUri.",
  properties: {
    numberE164CheckEnabled: {
      type: "boolean", default: true,
      description: "Set false for non-E.164 destinations such as SIP users or alphanumeric extensions. The number must still be alphanumeric with an optional leading +.",
    },
    extension: { type: "string", maxLength: 64 },
    assistantOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
    squadOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
    number: { type: "string", maxLength: 80 },
    sipUri: { type: "string", maxLength: 512 },
    name: { type: "string", maxLength: 200 },
    email: { type: "string", format: "email", maxLength: 320 },
    externalId: { type: "string", maxLength: 256 },
  },
};

const campaignServer = {
  type: "object",
  additionalProperties: false,
  description:
    "Where this Campaign reports on itself, and where its pre-dial questions go. Frozen with the Campaign: messages emitted hours later use the destination and selection chosen at launch.\n\nHeader VALUES are write-only. A read returns each configured header name with an empty value, so a Campaign read is safe to log. Credential material is never stored on a Campaign; only a reference is.",
  properties: {
    url: { type: "string", format: "uri", maxLength: 2048, description: "Must be a public HTTPS destination. Private, loopback, link-local and metadata addresses are refused at store time and re-checked against re-resolved DNS before every request." },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: 300, default: 20 },
    credentialId: { type: "string", maxLength: 100 },
    staticIpAddressesEnabled: { type: "boolean", default: false, description: "Modelled and currently refused when true: Acalys operates no fixed egress range, so storing it would imply a guarantee it is not providing." },
    encryptedPaths: { type: "array", maxItems: 50, items: { type: "string", maxLength: 256 }, description: "Modelled and currently refused when non-empty: Acalys has no payload encryption plan, so these paths would be stored without being applied." },
    headers: {
      type: "object", additionalProperties: { type: "string", maxLength: 2048 },
      description: "An Authorization header is refused when a credentialId is attached, rather than silently overriding it: a raw header shadowing a credential would bypass that credential's rotation and revocation.",
    },
    backoffPlan: {
      type: "object", additionalProperties: false,
      properties: {
        type: { type: "string", enum: ["fixed", "exponential"], default: "fixed" },
        maxRetries: { type: "integer", minimum: 0, maximum: 10, default: 0 },
        baseDelaySeconds: { type: "integer", minimum: 1, maximum: 60, default: 1 },
        excludedStatusCodes: { type: "array", maxItems: 100, uniqueItems: true, items: { type: "integer", minimum: 100, maximum: 599 }, description: "HTTP status codes that do not trigger a retry. Other non-2xx statuses consume the configured retry budget." },
      },
    },
  },
};

const paginationMeta = {
  type: "object",
  additionalProperties: false,
  required: ["itemsPerPage", "totalItems", "currentPage", "totalPages"],
  properties: {
    itemsPerPage: { type: "integer", minimum: 0 },
    totalItems: { type: "integer", minimum: 0 },
    currentPage: { type: "integer", minimum: 1 },
    totalPages: { type: "integer", minimum: 0 },
  },
};

export const CAMPAIGN_SCHEMAS: Record<string, any> = {
  CampaignOverrides: {
    type: "object",
    additionalProperties: true,
    description:
      "Assistant or Squad overrides, including variableValues. Campaign-level and per-contact overrides are deep-merged with the contact taking precedence, and the result is passed to ordinary Call admission -- there is no Campaign templating engine. Values reach the existing Call variable system at operator trust, so they cannot overwrite the server-owned call, assistant, customer, phoneNumber or transport namespaces. Prototype-mutating and secret-named keys are refused.",
  },
  CampaignSchedulePlan: {
    type: "object",
    additionalProperties: false,
    required: ["earliestAt"],
    description:
      "Absolute instants only; there is deliberately no timezone field on the wire. Eligibility is decided against the PostgreSQL clock, never a browser or worker clock.\n\nAfter a Campaign starts, contacts that cannot be dialed immediately wait for capacity for up to one hour, or until latestAt if that is sooner. Waiting is not redial: no Call exists for a waiting contact.",
    properties: {
      earliestAt: { type: "string", format: "date-time", description: "Must be in the future. A past instant is refused rather than treated as 'now'." },
      latestAt: { type: "string", format: "date-time" },
    },
  },
  CampaignCallTimeWindow: {
    type: "object",
    additionalProperties: false,
    required: ["windows", "timezone"],
    description: "When the Campaign may dial, in ONE time zone for the whole Campaign (the shape of Retell's batch-call call_time_window). Contacts are dialled only while the Campaign's local time is inside a window and on a listed day; outside it they stay pending, use no attempt, and are dialled once it opens. Fixed after creation and inherited by a duplicate. This is the customer's schedule, not a calling-hours compliance control: Acalys does not know each callee's time zone, and calling-hour law (TCPA, TRAI and others) stays the customer's responsibility. For contacts in several time zones, create one Campaign per zone.",
    properties: {
      windows: {
        type: "array", minItems: 1, maxItems: 24,
        items: {
          type: "object", additionalProperties: false, required: ["start", "end"],
          description: "Half-open [start, end) in minutes since local midnight. Never crosses midnight; use two windows for an overnight span.",
          properties: {
            start: { type: "integer", minimum: 0, maximum: 1439, example: 540 },
            end: { type: "integer", minimum: 1, maximum: 1440, example: 1020 },
          },
        },
      },
      timezone: { type: "string", maxLength: 64, example: "America/New_York", description: "IANA time zone. Required: Acalys never assumes one." },
      days: {
        type: "array", minItems: 1, maxItems: 7, uniqueItems: true,
        items: { type: "string", enum: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] },
        description: "Days the windows apply to. Omitted means every day.",
      },
    },
  },
  CampaignPredialPlan: {
    type: "object",
    additionalProperties: false,
    description:
      "Opts the Campaign into the blocking campaign.predial eligibility webhook. PRESENCE is the opt-in; enabled:false keeps the plan while turning the webhook off, which lets a duplicate inherit the configuration without inheriting the calls. Requires server.url.\n\nImmediately before dialing, Acalys POSTs to the Campaign server and waits. {\"eligible\": true} places the call; false skips the contact. Anything else -- a missing or non-boolean eligible, a malformed body, an HTTP error, an unreachable server or a timeout -- records contact.predial-failed and no call is placed. It fails closed.",
    properties: { enabled: { type: "boolean", default: true } },
  },
  DialPlanEntry: {
    type: "object",
    additionalProperties: false,
    required: ["phoneNumberId", "customers"],
    description: "One phone number and the customers dialed through it. Contacts keep their position across the whole campaign, so the audience reads in the order it was written.",
    properties: {
      phoneNumberId: { type: "string", maxLength: 100 },
      customers: { type: "array", minItems: 1, maxItems: 10000, items: { $ref: "#/components/schemas/CampaignCustomer" } },
    },
  },
  CampaignCustomer: campaignCustomer,
  CampaignServer: campaignServer,
  CampaignContactCounters: {
    type: "object",
    additionalProperties: false,
    required: ["pending", "dispatched", "completed", "failed", "skipped", "predialFailed"],
    description: "Sum all six for the total audience; pending plus dispatched is what is left to complete.",
    properties: Object.fromEntries(
      ["pending", "dispatched", "completed", "failed", "skipped", "predialFailed"]
        .map((name) => [name, { type: "integer", minimum: 0 }]),
    ),
  },
  CampaignCallMetrics: {
    type: "object",
    additionalProperties: false,
    required: ["dialed", "connected", "voicemail"],
    properties: {
      dialed: { type: "integer", minimum: 0, description: "Contacts a Call was actually placed for. Skipped and pre-dial-failed contacts are never counted: no Call existed, so there was nothing to answer." },
      connected: { type: "integer", minimum: 0, description: "Dialed Calls a HUMAN answered. Voicemail is a completed dialed call and does NOT count as connected. Divide by dialed for the pick-up rate." },
      voicemail: { type: "integer", minimum: 0, description: "Dialed Calls a machine answered. Reported separately because `connected` excludes them: the call still happened and still cost money. `connected + voicemail` is answered-by-anything, and never exceeds `dialed`." },
    },
  },
  CreateCampaignRequest: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 200 },
      assistantId: { type: "string", maxLength: 100 },
      workflowId: { type: "string", maxLength: 100, description: "Accepted by the schema and refused by the platform with CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE. Acalys has no Workflow execution domain; a workflowId Campaign could never place a call, and it is not reinterpreted as an Assistant or a Squad." },
      squadId: { type: "string", maxLength: 100 },
      phoneNumberId: { type: "string", maxLength: 100 },
      dialPlan: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/components/schemas/DialPlanEntry" } },
      schedulePlan: { $ref: "#/components/schemas/CampaignSchedulePlan" },
      customers: { type: "array", minItems: 1, maxItems: 10000, items: { $ref: "#/components/schemas/CampaignCustomer" } },
      maxConcurrency: {
        type: "integer", minimum: 1, maximum: 500, default: 10,
        description: "How many Calls this Campaign may have in flight. A separate limit from organization concurrency: a campaign slot reserves no organization capacity, and both limits hold at once. Additionally clamped to the organization's configured limit at create time.",
      },
      assistantOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
      squadOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
      server: { $ref: "#/components/schemas/CampaignServer" },
      serverMessages: {
        type: "array", maxItems: 11,
        items: { type: "string", enum: CAMPAIGN_SERVER_MESSAGE_VALUES },
        description: "Only selected types are delivered, and the selection is frozen with the Campaign. campaign.unarchived and campaign.job.continued are accepted for contract compatibility but are never emitted by this platform: there is no unarchive operation, and no publicly defined emission semantics for the latter.",
      },
      predialPlan: { $ref: "#/components/schemas/CampaignPredialPlan" },
      callTimeWindow: { $ref: "#/components/schemas/CampaignCallTimeWindow" },
      duplicateFromCampaignId: {
        type: "string", maxLength: 100,
        description: "Copy configuration from an existing Campaign. Supplied fields override copied ones, and supplied customers/dialPlan REPLACE the source's audience rather than merging with it. The copy gets a new id, new contact ids and a fresh lifecycle: no Call links, outcomes, dispatch timestamps or pre-dial results are carried over. The source's schedule window is not inherited, because an absolute instant chosen for another campaign has almost certainly passed. When server is omitted the copy inherits the source's server including its webhook header VALUES, which are re-encrypted for the copy and, as everywhere, never returned; a supplied server replaces the source's entirely. A source header that cannot be decrypted refuses the duplicate with CAMPAIGN_DUPLICATE_SERVER_HEADER_UNAVAILABLE.",
      },
    },
  },
  UpdateCampaignRequest: {
    type: "object",
    additionalProperties: false,
    required: ["status"],
    description: "Status-only cancellation. Configuration fields are refused, not ignored.",
    properties: {
      status: { type: "string", enum: ["cancelled", "ended"], description: "'ended' is the documented V1 alias for cancellation and is translated at the compatibility edge." },
    },
  },
  CampaignSummary: {
    type: "object",
    additionalProperties: false,
    required: ["status", "name", "id", "orgId", "createdAt", "updatedAt"],
    properties: {
      status: { type: "string", enum: CAMPAIGN_STATUS_VALUES },
      endedReason: {
        type: "string",
        enum: ["campaign.scheduled.ended-by-user", "campaign.in-progress.ended-by-user", "campaign.ended.success"],
      },
      name: { type: "string" },
      assistantId: { type: "string" },
      squadId: { type: "string" },
      phoneNumberId: { type: "string", description: "Absent in dialPlan mode, where each contact carries its own number." },
      schedulePlan: { $ref: "#/components/schemas/CampaignSchedulePlan" },
      maxConcurrency: { type: "integer" },
      assistantOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
      squadOverrides: { $ref: "#/components/schemas/CampaignOverrides" },
      server: { $ref: "#/components/schemas/CampaignServer" },
      serverMessages: { type: "array", items: { type: "string", enum: CAMPAIGN_SERVER_MESSAGE_VALUES } },
      predialPlan: { $ref: "#/components/schemas/CampaignPredialPlan" },
      callTimeWindow: { $ref: "#/components/schemas/CampaignCallTimeWindow" },
      contactCounters: { $ref: "#/components/schemas/CampaignContactCounters" },
      callMetrics: { $ref: "#/components/schemas/CampaignCallMetrics" },
      id: { type: "string" },
      orgId: { type: "string" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  CampaignContactWithOutcome: {
    type: "object",
    additionalProperties: false,
    required: ["id", "number", "status"],
    properties: {
      id: { type: "string" },
      number: { type: "string" },
      name: { type: "string" },
      status: { type: "string", enum: CAMPAIGN_CONTACT_STATUS_VALUES },
      callId: { type: "string", description: "Absent when this contact never produced a Call. Skipped and pre-dial-failed contacts never have one." },
      dispatchedAt: { type: "string", format: "date-time" },
      endedReason: { type: "string", description: "A projection of the Call's ended reason, or a campaign-side reason for a contact that never had a Call. The Call remains authoritative for its own outcome." },
    },
  },
  CampaignSummaryPaginatedResponse: {
    type: "object",
    additionalProperties: false,
    required: ["results", "metadata"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/CampaignSummary" } },
      metadata: { $ref: "#/components/schemas/CampaignPaginationMeta" },
    },
  },
  CampaignPaginatedResponse: {
    type: "object",
    additionalProperties: false,
    required: ["results", "metadata"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/Campaign" } },
      metadata: { $ref: "#/components/schemas/CampaignPaginationMeta" },
    },
  },
  CampaignContactPaginatedResponse: {
    type: "object",
    additionalProperties: false,
    required: ["results", "metadata"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/CampaignContactWithOutcome" } },
      metadata: { $ref: "#/components/schemas/CampaignPaginationMeta" },
    },
  },
  CampaignPaginationMeta: paginationMeta,
};

/**
 * The full `Campaign`, derived from `CampaignSummary` so the fields they share cannot drift:
 * the summary's properties minus `contactCounters` / `callMetrics`, plus the audience, the
 * `calls` map and the five Call counters.
 */
const summaryProperties = Object.fromEntries(
  Object.entries(CAMPAIGN_SCHEMAS.CampaignSummary.properties as Record<string, unknown>)
    .filter(([name]) => name !== "contactCounters" && name !== "callMetrics"),
);

CAMPAIGN_SCHEMAS.Campaign = {
  type: "object",
  additionalProperties: false,
  required: [
    "status", "name", "id", "orgId", "createdAt", "updatedAt", "calls",
    "callsCounterScheduled", "callsCounterQueued", "callsCounterInProgress",
    "callsCounterEndedVoicemail", "callsCounterEnded",
  ],
  properties: {
    ...summaryProperties,
    customers: {
      type: "array",
      items: { $ref: "#/components/schemas/CampaignCustomer" },
      description: "The audience, in order, for a single-number campaign. Absent in dialPlan mode. numberE164CheckEnabled is not echoed: it instructed validation at create and is not stored.",
    },
    dialPlan: {
      type: "array",
      items: { $ref: "#/components/schemas/DialPlanEntry" },
      description: "The audience grouped by the number that dials it, for a multi-number campaign. Two adjacent entries naming the same number are returned as one.",
    },
    calls: {
      type: "object",
      additionalProperties: { type: "object", additionalProperties: false, properties: {} },
      description: "Keyed by the id of every Call this campaign has placed. The values are empty: the contract leaves them undefined, and a contact's outcome is served by GET /v2/campaign/{id}/contacts.",
    },
    callsCounterScheduled: { type: "integer", minimum: 0 },
    callsCounterQueued: { type: "integer", minimum: 0 },
    callsCounterInProgress: { type: "integer", minimum: 0, description: "Calls ringing, in progress or forwarding." },
    callsCounterEndedVoicemail: {
      type: "integer",
      minimum: 0,
      description: "Ended Calls a machine answered, from the Call's observed answer classification rather than the wording of its ended reason.",
    },
    callsCounterEnded: { type: "integer", minimum: 0 },
  },
};

const legacyNote =
  "Legacy route, still published by the current contract. It is a compatibility edge over the same Campaign domain as /v2/campaign -- not a second implementation -- and presents the full Campaign shape.";

const audienceBudgetResponse = errorResponse(
  "CAMPAIGN_RESPONSE_AUDIENCE_TOO_LARGE: the page's combined audience exceeds what one full-shape response may carry. Request fewer campaigns, or use GET /v2/campaign.",
);

CAMPAIGN_PATHS["/campaign"] = {
  get: {
    tags: ["Campaigns"],
    summary: "List Campaigns (legacy, full shape)",
    description: `${legacyNote} Shares its filters, ordering and pagination with GET /v2/campaign. Because every result carries its audience, a page is refused rather than truncated when the combined audience is too large.`,
    security: apiKeySecurity,
    parameters: listParameters.filter((parameter) => parameter !== includeCountersParameter),
    responses: {
      "200": legacyCampaignListResponse,
      "401": errorResponse("API key missing or invalid"),
      "403": errorResponse("campaign:read scope missing"),
      "422": audienceBudgetResponse,
      "429": rateLimitResponse,
    },
  },
  post: {
    tags: ["Campaigns"],
    summary: "Create a Campaign (legacy)",
    description: `${legacyNote} Identical to POST /v2/campaign, with its own Idempotency-Key namespace.`,
    security: apiKeySecurity,
    parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
    requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCampaignRequest" } } } },
    responses: {
      ...createResponses,
      "201": {
        ...campaignResponse("Campaign and its complete audience were committed in one transaction."),
        headers: { Location: { description: "Canonical legacy URL of the created Campaign.", schema: { type: "string" } } },
      },
    },
  },
};

CAMPAIGN_PATHS["/campaign/{id}"] = {
  get: {
    tags: ["Campaigns"],
    summary: "Get a Campaign (legacy, full shape)",
    description: legacyNote,
    security: apiKeySecurity,
    parameters: [{ $ref: "#/components/parameters/ResourceId" }],
    responses: {
      "200": campaignResponse(),
      "401": errorResponse("API key missing or invalid"),
      "403": errorResponse("campaign:read scope missing"),
      "404": errorResponse("Campaign not found in caller organization"),
      "429": rateLimitResponse,
    },
  },
  patch: {
    ...CAMPAIGN_PATHS["/v2/campaign/{id}"].patch,
    summary: "Cancel a Campaign (legacy, status-only)",
    description: `${legacyNote} The legacy DTO is the same UpdateCampaignDto V2 takes, and means the same thing: configuration is locked at creation in both, so this cancels and refuses every configuration field.`,
  },
  delete: {
    ...CAMPAIGN_PATHS["/v2/campaign/{id}"].delete,
    summary: "Archive a Campaign (legacy, soft)",
    description: `${legacyNote} Archiving deletes nothing.`,
  },
};
