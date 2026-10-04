/**
 * OpenAPI for US messaging registration (SMS phase 3A). Acalys concepts: business profiles and
 * brands discovered from the business's provider account, campaigns and toll-free verifications
 * drafted here and submitted only on request, senders attached to campaigns, readiness.
 */

const tags = ["Messaging compliance"];
const security = [{ DashboardSession: [] }];
const error = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } });
const ok = (description: string, ref: string) => ({ description, content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } });
const list = (description: string, ref: string) => ({ description, content: { "application/json": { schema: {
  type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: { $ref: `#/components/schemas/${ref}` } } },
} } } });
const id = (name = "id") => ({ name, in: "path", required: true, schema: { type: "string", maxLength: 100 } });
const key = { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 255 } };
const read = { "401": error("Authentication required"), "403": error("Insufficient permissions") };
const write = { ...read, "404": error("Not found in this organization"), "409": error("Not possible in the record's current state"), "422": error("Validation failed") };
const provider = { "502": error("The provider could not be reached; nothing changed (retryable)") };
const body = (ref: string) => ({ required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } });
const op = (summary: string, description: string, rest: Record<string, unknown>) => ({ tags, security, summary, description, ...rest });

export const US_MESSAGING_PATHS: Record<string, any> = {
  "/dashboard/v1/messaging/us/requirements": {
    get: op("US messaging requirements", "The enforced US policy version, the routes and what each needs, the grace date for senders that existed before enforcement, the account model, each provider's integration reach, and the authoritative sources (with status and effective dates) the policy rests on. Static; calls no provider.",
      { responses: { "200": { description: "Requirements", content: { "application/json": { schema: { type: "object" } } } }, ...read } }),
  },
  "/dashboard/v1/messaging/us/accounts/{providerAccountId}/sync": {
    post: op("Discover US registrations from a provider account",
      "Reads the account's business profiles, A2P brands, campaigns (with their messaging services and senders) and toll-free verifications from the provider and records them with the provider's status (source provider_api). Read-only on the provider: nothing is created, changed or charged there. Requires phone_number:write; audited.",
      { parameters: [id("providerAccountId")], responses: { "200": { description: "Counts recorded", content: { "application/json": { schema: { type: "object" } } } }, ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/business-profiles": {
    get: op("List US business profiles", "Business profiles discovered from the provider: identity and status only.", { responses: { "200": list("Newest first", "UsBusinessProfile"), ...read } }),
  },
  "/dashboard/v1/messaging/us/brands": {
    get: op("List A2P brands", "Brands discovered from the provider. Brand registration happens in the provider's console for a business's own account.", { responses: { "200": list("Newest first", "UsA2pBrand"), ...read } }),
  },
  "/dashboard/v1/messaging/us/brands/{id}/use-cases": {
    get: op("A brand's available campaign use cases", "The provider's own use-case codes for this brand, fetched (cached ten minutes), never a list kept by Acalys.",
      { parameters: [id()], responses: { "200": { description: "Use cases", content: { "application/json": { schema: { type: "object", required: ["brandId", "useCases"], properties: { brandId: { type: "string" }, useCases: { type: "array", items: { type: "string" } } } } } } }, ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/campaigns": {
    get: op("List A2P campaigns", "Campaigns: drafts, submitted and discovered, with their senders' assignment states.", { responses: { "200": list("Newest first", "UsA2pCampaign"), ...read } }),
    post: op("Draft an A2P campaign", "A draft on one of the organization's brands. No provider side effect; may be incomplete. Requires phone_number:write; audited.",
      { requestBody: body("UsA2pCampaignDraftInput"), responses: { "201": ok("Drafted", "UsA2pCampaign"), ...write } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}": {
    get: op("Get an A2P campaign", "One campaign.", { parameters: [id()], responses: { "200": ok("The campaign", "UsA2pCampaign"), ...read, "404": error("Not found") } }),
    patch: op("Change a campaign draft", "Only while a draft; a submitted campaign is the provider's to review.",
      { parameters: [id()], requestBody: body("UsA2pCampaignDraftPatch"), responses: { "200": ok("Changed", "UsA2pCampaign"), ...write } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}/submit": {
    post: op("Submit an A2P campaign",
      "Submits a draft to the provider: a paid, reviewed registration, so it needs acknowledgeFees true and an Idempotency-Key (a retry never submits twice; a lost answer is reconciled, never repeated). Refused before any provider call when the brand is not approved by the provider (US_A2P_BRAND_APPROVAL_REQUIRED) or the draft is incomplete under the rules in force at submission (US_A2P_CAMPAIGN_INCOMPLETE, with problems; privacyPolicyUrl and termsAndConditionsUrl are required for submissions from 2026-06-30). Creates a messaging service first when the draft names none, set to use each sender's own inbound webhook.",
      { parameters: [id(), key], requestBody: body("UsSubmitCampaignInput"), responses: { "200": ok("Submitted (or its outcome is being confirmed: see lastOperation)", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}/senders": {
    post: op("Attach a sender to a campaign",
      "Adds a US long code to the campaign's messaging service on the provider. The sender must be on the campaign's provider account and in no other campaign (a sender belongs to one messaging service). Confirmed only when read back from the provider with the sender's inbound route still reaching Acalys. Idempotency-Key required.",
      { parameters: [id(), key], requestBody: body("UsSenderInput"), responses: { "200": ok("Attached or pending confirmation", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}/senders/{endpointId}": {
    delete: op("Detach a sender from a campaign", "Removes the sender from the campaign's messaging service, then unlinks it. Idempotency-Key required.",
      { parameters: [id(), id("endpointId"), key], responses: { "200": ok("Detached", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications": {
    get: op("List toll-free verifications", "One per toll-free sender. The registration number is masked.", { responses: { "200": list("Newest first", "UsTollFreeVerification"), ...read } }),
    post: op("Draft a toll-free verification", "For one of the organization's NANP toll-free numbers on a provider account. No provider side effect. The registration number and notification e-mail are stored encrypted. Audited.",
      { requestBody: body("UsTollFreeDraftInput"), responses: { "201": ok("Drafted", "UsTollFreeVerification"), ...write } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications/{id}": {
    get: op("Get a toll-free verification", "One verification.", { parameters: [id()], responses: { "200": ok("The verification", "UsTollFreeVerification"), ...read, "404": error("Not found") } }),
    patch: op("Change a toll-free verification", "A draft, or a rejected verification the provider allows to be corrected (editAllowed, before editExpiration).",
      { parameters: [id()], requestBody: body("UsTollFreeDraftPatch"), responses: { "200": ok("Changed", "UsTollFreeVerification"), ...write } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications/{id}/submit": {
    post: op("Submit a toll-free verification",
      "Submits (or, when rejected and correctable, resubmits) to the provider. Requires the business profile approved by the provider (US_BUSINESS_PROFILE_APPROVAL_REQUIRED) and a complete draft under the rules in force at submission (US_TFV_INCOMPLETE; privacyPolicyUrl and termsAndConditionsUrl are required for submissions from 2026-09-15). Idempotency-Key required.",
      { parameters: [id(), key], responses: { "200": ok("Submitted (or its outcome is being confirmed)", "UsTollFreeVerification"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/registrations/{id}/reconcile": {
    post: op("Refresh a registration from the provider", "Reads its status (and a lost operation's outcome) from the provider now; at most once a minute per registration.",
      { parameters: [id()], responses: { "204": { description: "Refreshed" }, ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/endpoint-report": {
    get: op("US sender report", "Every active US sender of the organization with its readiness, route, grace state and requirement checklist. Read-only.",
      { responses: { "200": { description: "Report", content: { "application/json": { schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "object" } } } } } } }, ...read } }),
  },
};

const lifecycle = {
  registrationId: { type: "string" },
  status: { type: "string", enum: ["draft", "action_required", "submitted", "pending", "approved", "rejected", "suspended", "expired", "cancelled"] },
  statusCode: { type: "string", description: "One machine-readable code, e.g. US_A2P_BRAND_PENDING, US_TFV_REJECTED." },
  source: { type: "string" },
  verified: { type: "boolean" },
  usable: { type: "boolean", description: "Approved by the provider (or an Acalys operator's check) and not lapsed. Never a legal certification." },
  providerStatus: { type: ["string", "null"], description: "The provider's own status word: diagnostics only." },
  providerErrorCodes: { type: "array", items: { type: "string" } },
  lastReconciledAt: { type: ["string", "null"], format: "date-time" },
  submittedAt: { type: ["string", "null"], format: "date-time" },
  approvedAt: { type: ["string", "null"], format: "date-time" },
  rejectedAt: { type: ["string", "null"], format: "date-time" },
  suspendedAt: { type: ["string", "null"], format: "date-time" },
};
const operation = { type: ["object", "null"], properties: {
  id: { type: "string" }, operation: { type: "string" }, state: { type: "string", enum: ["started", "succeeded", "refused", "outcome_unknown", "verified_absent"] },
  failureCode: { type: ["string", "null"] }, startedAt: { type: "string", format: "date-time" }, completedAt: { type: ["string", "null"], format: "date-time" },
} };
const nullableString = { type: ["string", "null"] };
const strings = { type: "array", items: { type: "string" } };
const campaignDraft = {
  useCase: { type: "string", pattern: "^[A-Z0-9_]{2,64}$" }, messagingServiceSid: nullableString, description: nullableString, messageFlow: nullableString,
  messageSamples: strings, hasEmbeddedLinks: { type: ["boolean", "null"] }, hasEmbeddedPhone: { type: ["boolean", "null"] }, optInMessage: nullableString,
  optOutMessage: nullableString, helpMessage: nullableString, optInKeywords: strings, optOutKeywords: strings, helpKeywords: strings,
  subscriberOptIn: { type: ["boolean", "null"] }, ageGated: { type: "boolean" }, directLending: { type: "boolean" },
  privacyPolicyUrl: nullableString, termsAndConditionsUrl: nullableString,
};
const tollFreeDraft = {
  businessProfileId: nullableString, businessName: nullableString, businessWebsite: nullableString, notificationEmail: nullableString,
  businessType: nullableString, businessRegistrationNumber: nullableString, businessRegistrationAuthority: nullableString,
  businessRegistrationCountry: nullableString, doingBusinessAs: nullableString, useCaseCategories: strings, useCaseSummary: nullableString,
  productionMessageSample: nullableString, optInType: nullableString, optInImageUrls: strings, messageVolume: nullableString,
  optInConfirmationMessage: nullableString, helpMessageSample: nullableString, optInKeywords: strings, ageGatedContent: { type: "boolean" },
  additionalInformation: nullableString, privacyPolicyUrl: nullableString, termsAndConditionsUrl: nullableString,
};

export const US_MESSAGING_SCHEMAS: Record<string, any> = {
  UsBusinessProfile: { type: "object", properties: { id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, customerProfileSid: { type: "string" }, friendlyName: nullableString, ...lifecycle } },
  UsA2pBrand: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, businessProfileId: nullableString,
    brandRegistrationSid: { type: "string" }, brandType: nullableString, identityStatus: nullableString, tcrBrandId: nullableString,
    brandScore: { type: ["integer", "null"] }, origin: { type: "string", enum: ["discovered", "acalys"] }, ...lifecycle,
  } },
  UsA2pCampaign: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, brandId: { type: "string" },
    serviceUsesSenderWebhook: { type: ["boolean", "null"] }, campaignSid: nullableString, tcrCampaignId: nullableString, ...campaignDraft,
    origin: { type: "string", enum: ["discovered", "acalys"] },
    senders: { type: "array", items: { type: "object", properties: {
      endpointId: { type: "string" }, assignmentStatus: { type: "string", enum: ["unverified", "pending", "confirmed", "failed", "removed"] },
      assignmentFailureCode: nullableString, assignmentCheckedAt: { type: ["string", "null"], format: "date-time" },
    } } },
    lastOperation: operation, ...lifecycle,
  } },
  UsA2pCampaignDraftInput: { type: "object", additionalProperties: false, required: ["brandId", "useCase"], properties: { brandId: { type: "string" }, ...campaignDraft } },
  UsA2pCampaignDraftPatch: { type: "object", additionalProperties: false, properties: campaignDraft },
  UsSubmitCampaignInput: { type: "object", additionalProperties: false, required: ["acknowledgeFees"], properties: { acknowledgeFees: { type: "boolean" } } },
  UsSenderInput: { type: "object", additionalProperties: false, required: ["endpointId"], properties: { endpointId: { type: "string" } } },
  UsTollFreeVerification: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, endpointId: { type: "string" },
    tollfreeNumber: { type: "string" }, verificationSid: nullableString, customerProfileSid: nullableString,
    businessRegistrationNumberMasked: { type: ["string", "null"], description: "Last four characters only." },
    ...Object.fromEntries(Object.entries(tollFreeDraft).filter(([name]) => name !== "businessRegistrationNumber" && name !== "businessProfileId")),
    editAllowed: { type: ["boolean", "null"] }, editExpiration: { type: ["string", "null"], format: "date-time" },
    origin: { type: "string", enum: ["discovered", "acalys"] }, lastOperation: operation, ...lifecycle,
  } },
  UsTollFreeDraftInput: { type: "object", additionalProperties: false, required: ["endpointId"], properties: { endpointId: { type: "string" }, ...tollFreeDraft } },
  UsTollFreeDraftPatch: { type: "object", additionalProperties: false, properties: tollFreeDraft },
};
