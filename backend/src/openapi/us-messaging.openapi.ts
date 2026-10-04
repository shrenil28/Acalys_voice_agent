/**
 * OpenAPI for US messaging registration (SMS phase 3A; any provider since 3B). Acalys concepts:
 * business profiles and brands discovered from the business's provider account (or brands drafted
 * here for a provider that takes them by API), campaigns and toll-free verifications drafted here
 * and submitted only on request, senders assigned to campaigns, readiness.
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
    get: op("US messaging requirements", "The enforced US policy version, the routes and what each needs, the grace date for senders that existed before enforcement, the account model, each provider's integration reach and shape (providerCapabilities: whether brands are registered by API, campaigns kept in a container, a sole proprietor verified by PIN, a toll-free verification carrying a business profile or the business's own contact), what each provider asks for in a submission (providerRequirements: enumerations and required details), and the authoritative sources (with status and effective dates) the policy rests on. Static; calls no provider.",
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
    get: op("List A2P brands", "Brands discovered from the provider, and brands drafted here for a provider that takes them by API (providerCapabilities.brandRegistration api).", { responses: { "200": list("Newest first", "UsA2pBrand"), ...read } }),
    post: op("Draft an A2P brand",
      "A brand on one of the organization's provider accounts, for a provider that takes brands by API (US_BRAND_REGISTRATION_NOT_SUPPORTED otherwise: there, brands are registered in the provider's console and discovered). No provider side effect; may be incomplete. Tax ids, contact names, e-mails, phones and the address are stored encrypted and returned masked. Requires phone_number:write; audited.",
      { requestBody: body("UsA2pBrandDraftInput"), responses: { "201": ok("Drafted", "UsA2pBrand"), ...write } }),
  },
  "/dashboard/v1/messaging/us/brands/{id}": {
    get: op("Get an A2P brand", "One brand.", { parameters: [id()], responses: { "200": ok("The brand", "UsA2pBrand"), ...read, "404": error("Not found") } }),
    patch: op("Change a brand draft", "Only a brand drafted here and not yet submitted.",
      { parameters: [id()], requestBody: body("UsA2pBrandDraftPatch"), responses: { "200": ok("Changed", "UsA2pBrand"), ...write } }),
  },
  "/dashboard/v1/messaging/us/brands/{id}/submit": {
    post: op("Register an A2P brand",
      "Registers a drafted brand with the provider: a paid registration (the provider's brand fee), so it needs acknowledgeFees true and an Idempotency-Key; a lost answer is reconciled (found again by what it was submitted as), never repeated. Refused before any provider call when incomplete (US_A2P_BRAND_INCOMPLETE, with problems). A sole proprietor's brand then waits for its owner's one-time PIN.",
      { parameters: [id(), key], requestBody: body("UsSubmitBrandInput"), responses: { "200": ok("Submitted (or its outcome is being confirmed: see lastOperation)", "UsA2pBrand"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/brands/{id}/otp": {
    post: op("Send a sole proprietor's verification PIN",
      "Asks the provider to text a one-time PIN to the sole proprietor's mobile (providerCapabilities.soleProprietorVerification otp). Each request sends a text: Idempotency-Key required.",
      { parameters: [id(), key], responses: { "200": ok("Requested (see otp)", "UsA2pBrand"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/brands/{id}/otp/verify": {
    post: op("Verify a sole proprietor's PIN",
      "Hands the PIN the owner received to the provider (US_BRAND_OTP_REJECTED when it does not accept it). The PIN is never stored, logged, audited or returned. The brand is approved only when the provider then reports its identity verified. Idempotency-Key required.",
      { parameters: [id(), key], requestBody: body("UsBrandOtpVerifyInput"), responses: { "200": ok("Accepted by the provider (see otp and status)", "UsA2pBrand"), ...write, ...provider } }),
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
      "Submits a draft to the provider: a paid, reviewed registration, so it needs acknowledgeFees true (and acknowledgeProviderTerms true where the provider asks the business to accept its campaign terms: US_PROVIDER_TERMS_NOT_ACKNOWLEDGED) and an Idempotency-Key (a retry never submits twice; a lost answer is reconciled -- by the campaign's own id where the provider takes Acalys' reference -- never repeated). Refused before any provider call when the brand is not approved by the provider (US_A2P_BRAND_APPROVAL_REQUIRED) or the draft is incomplete under the rules in force at submission (US_A2P_CAMPAIGN_INCOMPLETE, with problems; privacyPolicyUrl and termsAndConditionsUrl are required for submissions from 2026-06-30). For a provider that keeps campaigns in a messaging service, creates one first when the draft names none, set to use each sender's own inbound webhook.",
      { parameters: [id(), key], requestBody: body("UsSubmitCampaignInput"), responses: { "200": ok("Submitted (or its outcome is being confirmed: see lastOperation)", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}/senders": {
    post: op("Attach a sender to a campaign",
      "Assigns a US long code to the campaign on the provider: into its messaging service, or to the campaign directly, as the provider keeps it. The sender must be on the campaign's provider account, in no other campaign, and its inbound texts must already reach Acalys (US_SENDER_INBOUND_ROUTE_NOT_READY). Confirmed only when read back from the provider -- accepted but not yet in place stays pending -- with the sender's inbound route still Acalys'. Idempotency-Key required.",
      { parameters: [id(), key], requestBody: body("UsSenderInput"), responses: { "200": ok("Attached or pending confirmation", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/campaigns/{id}/senders/{endpointId}": {
    delete: op("Detach a sender from a campaign", "Removes the sender from the campaign's messaging service, then unlinks it. Idempotency-Key required.",
      { parameters: [id(), id("endpointId"), key], responses: { "200": ok("Detached", "UsA2pCampaign"), ...write, ...provider } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications": {
    get: op("List toll-free verifications", "One per toll-free sender. The registration number is masked.", { responses: { "200": list("Newest first", "UsTollFreeVerification"), ...read } }),
    post: op("Draft a toll-free verification", "For one of the organization's NANP toll-free numbers on a provider account. No provider side effect. A value the provider does not offer is refused when saved (US_TFV_VALUE_NOT_OFFERED). The business's identity is a business profile or its own contact and address, as the provider takes it (providerCapabilities.tollFreeBusinessIdentity). The registration number, notification e-mail, contact and address are stored encrypted. Audited.",
      { requestBody: body("UsTollFreeDraftInput"), responses: { "201": ok("Drafted", "UsTollFreeVerification"), ...write } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications/{id}": {
    get: op("Get a toll-free verification", "One verification.", { parameters: [id()], responses: { "200": ok("The verification", "UsTollFreeVerification"), ...read, "404": error("Not found") } }),
    patch: op("Change a toll-free verification", "A draft, or a rejected verification the provider allows to be corrected (editAllowed, before editExpiration).",
      { parameters: [id()], requestBody: body("UsTollFreeDraftPatch"), responses: { "200": ok("Changed", "UsTollFreeVerification"), ...write } }),
  },
  "/dashboard/v1/messaging/us/toll-free-verifications/{id}/submit": {
    post: op("Submit a toll-free verification",
      "Submits (or, when rejected and correctable, resubmits) to the provider. Requires, where the provider takes one, the business profile approved by the provider (US_BUSINESS_PROFILE_APPROVAL_REQUIRED), and a complete draft under the rules in force at submission and the provider's own (US_TFV_INCOMPLETE; privacyPolicyUrl and termsAndConditionsUrl are required for submissions from 2026-09-15 whatever the provider). Idempotency-Key required.",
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
  productionMessageSample: nullableString, optInType: nullableString, optInWorkflow: nullableString, optInImageUrls: strings, messageVolume: nullableString,
  optInConfirmationMessage: nullableString, helpMessageSample: nullableString, optInKeywords: strings, ageGatedContent: { type: "boolean" },
  additionalInformation: nullableString, privacyPolicyUrl: nullableString, termsAndConditionsUrl: nullableString,
  contact: { type: ["object", "null"], additionalProperties: false, description: "The business's own contact and address, for a provider whose verification carries them.", properties: {
    contactFirstName: nullableString, contactLastName: nullableString, contactEmail: nullableString, contactPhone: nullableString,
    addressLine1: nullableString, addressLine2: nullableString, city: nullableString, state: nullableString, postalCode: nullableString,
  } },
};
const brandDraft = {
  displayName: { type: "string" }, companyName: nullableString, vertical: nullableString, website: nullableString, country: { type: ["string", "null"], enum: ["US", "CA", null] },
  stockSymbol: nullableString, stockExchange: nullableString, altBusinessIdType: nullableString, altBusinessId: nullableString, ein: nullableString,
  firstName: nullableString, lastName: nullableString, phone: nullableString, mobilePhone: nullableString, email: nullableString,
  businessContactEmail: nullableString, street: nullableString, city: nullableString, state: nullableString, postalCode: nullableString,
};

export const US_MESSAGING_SCHEMAS: Record<string, any> = {
  UsBusinessProfile: { type: "object", properties: { id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, customerProfileSid: { type: "string" }, friendlyName: nullableString, ...lifecycle } },
  UsA2pBrand: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, businessProfileId: nullableString,
    brandRegistrationSid: { type: ["string", "null"], description: "The provider's id; null for a brand drafted here and not yet submitted." },
    brandType: nullableString, identityStatus: nullableString, tcrBrandId: nullableString,
    brandScore: { type: ["integer", "null"] }, origin: { type: "string", enum: ["discovered", "acalys"] },
    draft: { type: ["object", "null"], description: "What the business entered, for a brand drafted here: tax ids masked, phones by their last four digits, the street and postal code only as provided.", properties: {
      entityType: nullableString, displayName: nullableString, companyName: nullableString, vertical: nullableString, website: nullableString, country: nullableString,
      stockSymbol: nullableString, stockExchange: nullableString, altBusinessIdType: nullableString, einMasked: nullableString, altBusinessIdMasked: nullableString,
      firstName: nullableString, lastName: nullableString, email: nullableString, businessContactEmail: nullableString, phoneMasked: nullableString,
      mobilePhoneMasked: nullableString, city: nullableString, state: nullableString, streetProvided: { type: "boolean" }, postalCodeProvided: { type: "boolean" },
    } },
    otp: { type: ["object", "null"], description: "A sole proprietor's one-time PIN: when one was last sent and what the provider last said of it.", properties: {
      requestedAt: { type: ["string", "null"], format: "date-time" }, status: nullableString,
    } },
    lastOperation: operation, ...lifecycle,
  } },
  UsA2pBrandDraftInput: { type: "object", additionalProperties: false, required: ["providerAccountId", "entityType", "displayName"], properties: {
    providerAccountId: { type: "string" }, entityType: { type: "string", enum: ["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"] }, ...brandDraft,
  } },
  UsA2pBrandDraftPatch: { type: "object", additionalProperties: false, properties: brandDraft },
  UsSubmitBrandInput: { type: "object", additionalProperties: false, required: ["acknowledgeFees"], properties: { acknowledgeFees: { type: "boolean" } } },
  UsBrandOtpVerifyInput: { type: "object", additionalProperties: false, required: ["pin"], properties: { pin: { type: "string", pattern: "^[0-9A-Za-z]{4,10}$" } } },
  UsA2pCampaign: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, brandId: { type: "string" },
    campaignContainer: { type: "string", enum: ["messaging_service", "none"], description: "Where the provider keeps the campaign: a messaging service its senders join, or nowhere (senders are assigned to it directly)." },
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
  UsSubmitCampaignInput: { type: "object", additionalProperties: false, required: ["acknowledgeFees"], properties: {
    acknowledgeFees: { type: "boolean" },
    acknowledgeProviderTerms: { type: "boolean", description: "The business accepts the provider's campaign terms; required where the provider asks (providerCapabilities.campaignTermsAcknowledgement)." },
  } },
  UsSenderInput: { type: "object", additionalProperties: false, required: ["endpointId"], properties: { endpointId: { type: "string" } } },
  UsTollFreeVerification: { type: "object", properties: {
    id: { type: "string" }, providerAccountId: { type: "string" }, provider: { type: "string" }, endpointId: { type: "string" },
    tollfreeNumber: { type: "string" }, verificationSid: nullableString, customerProfileSid: nullableString,
    businessRegistrationNumberMasked: { type: ["string", "null"], description: "Last four characters only." },
    ...Object.fromEntries(Object.entries(tollFreeDraft).filter(([name]) => !["businessRegistrationNumber", "businessProfileId", "contact"].includes(name))),
    contact: { type: ["object", "null"], description: "The business's contact, the phone by its last four digits and the address only as provided.", properties: {
      contactFirstName: nullableString, contactLastName: nullableString, contactEmail: nullableString, contactPhoneMasked: nullableString,
      city: nullableString, state: nullableString, addressProvided: { type: "boolean" }, postalCodeProvided: { type: "boolean" },
    } },
    editAllowed: { type: ["boolean", "null"] }, editExpiration: { type: ["string", "null"], format: "date-time" },
    origin: { type: "string", enum: ["discovered", "acalys"] }, lastOperation: operation, ...lifecycle,
  } },
  UsTollFreeDraftInput: { type: "object", additionalProperties: false, required: ["endpointId"], properties: { endpointId: { type: "string" }, ...tollFreeDraft } },
  UsTollFreeDraftPatch: { type: "object", additionalProperties: false, properties: tollFreeDraft },
};
