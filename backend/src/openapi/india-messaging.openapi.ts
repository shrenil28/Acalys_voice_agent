/**
 * OpenAPI for India messaging setup (SMS phase 4A): the business's DLT records -- Principal
 * Entities, Headers, Content and Consent Templates, whitelisted resources, Telemarketer chains and
 * routes -- and each Header's readiness. Nothing here talks to a DLT platform or a provider; no
 * regulatory id is generated; only Acalys records approval.
 */

const tags = ["Messaging compliance"];
const security = [{ DashboardSession: [] }];
const error = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } });
const ok = (description: string, ref: string) => ({ description, content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } });
const list = (description: string, ref: string) => ({ description, content: { "application/json": { schema: {
  type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: { $ref: `#/components/schemas/${ref}` } } },
} } } });
const id = () => ({ name: "id", in: "path", required: true, schema: { type: "string", maxLength: 100 } });
const read = { "401": error("Authentication required"), "403": error("Insufficient permissions") };
const write = { ...read, "404": error("Not found in this organization"), "409": error("Not possible in the record's current state, or already recorded"), "422": error("Validation failed") };
const body = (ref: string) => ({ required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } });
const op = (summary: string, description: string, rest: Record<string, unknown>) => ({ tags, security, summary, description, ...rest });
const object = { type: "object" };
const submit = (what: string) => ({
  post: op(`Mark a ${what} as filed on the DLT portal`,
    `The business says it filed this ${what} on its DLT portal: the record moves to submitted (optionally with the DLT-issued id). Approval is never the customer's to record: only an Acalys operator who checked the DLT record (manual_verified), or later a provider, makes it usable.`,
    { parameters: [id()], requestBody: { required: false, content: { "application/json": { schema: { $ref: "#/components/schemas/IndiaSubmitInput" } } } },
      responses: { "200": ok("Submitted", "MessagingRegistration"), ...write } }),
});

export const INDIA_MESSAGING_PATHS: Record<string, any> = {
  "/dashboard/v1/messaging/india/requirements": {
    get: op("India messaging requirements",
      "The enforced India policy version, what the domestic DLT route needs, that no India delivery provider is integrated yet (compliant sends stop at INDIA_DELIVERY_PROVIDER_REQUIRED), that inbound is not supported, and the dated TRAI sources with their status (active, transitional, future) and applicability (sms, voice). A future source (the Third Amendment 2026, its Gazette date unverified) is never applied. Static.",
      { responses: { "200": { description: "Requirements", content: { "application/json": { schema: object } } }, ...read } }),
  },
  "/dashboard/v1/messaging/india/readiness": {
    get: op("India Header readiness",
      "Each Header with its checklist (Principal Entity, Header, Telemarketer chain, route), its delivery account (the organization's existing provider connection) and transport. policyReady is the India policy alone; status is ready only when the transport is usable too. A Header on a provider with no India DLT transport reads blocked with delivery_provider_not_implemented; on Exotel (SMS phase 4B), action_required until an Acalys operator verifies its Sender ID on the account. Transport always states outbound, inbound (false) and two-way (false).",
      { responses: { "200": { description: "Headers", content: { "application/json": { schema: object } } }, ...read } }),
  },
  "/dashboard/v1/messaging/india/principal-entities": {
    get: op("List Principal Entities", "The organization's registered Senders.", { responses: { "200": list("Newest first", "IndiaPrincipalEntity"), ...read } }),
    post: op("Record a Principal Entity", "A draft. The DLT Entity ID, when given, is the one the DLT platform issued; Acalys never invents one. Audited.",
      { requestBody: body("IndiaPrincipalEntityInput"), responses: { "201": ok("Recorded", "IndiaPrincipalEntity"), ...write } }),
  },
  "/dashboard/v1/messaging/india/principal-entities/{id}": {
    get: op("Get a Principal Entity", "One Principal Entity.", { parameters: [id()], responses: { "200": ok("The Principal Entity", "IndiaPrincipalEntity"), ...read, "404": error("Not found") } }),
    patch: op("Change a Principal Entity draft", "Only while draft or action required.",
      { parameters: [id()], requestBody: body("IndiaPrincipalEntityPatch"), responses: { "200": ok("Changed", "IndiaPrincipalEntity"), ...write } }),
  },
  "/dashboard/v1/messaging/india/principal-entities/{id}/submit": submit("Principal Entity"),
  "/dashboard/v1/messaging/india/principal-entities/{id}/resources": {
    get: op("List whitelisted resources", "URLs, domains, OTT/APK links and callback numbers declared for this Principal Entity.",
      { parameters: [id()], responses: { "200": list("Newest first", "IndiaAllowedResource"), ...read, "404": error("Not found") } }),
    post: op("Declare a whitelisted resource",
      "A literal domain, URL, OTT/APK link or callback number (never a pattern), optionally for one template. A declaration is not whitelisting: a value is checked only against entries an Acalys operator verified. Nothing is fetched to decide anything.",
      { parameters: [id()], requestBody: body("IndiaAllowedResourceInput"), responses: { "201": ok("Declared", "IndiaAllowedResource"), ...write } }),
  },
  "/dashboard/v1/messaging/india/resources/{id}": {
    delete: op("Remove a whitelisted resource", "Audited.", { parameters: [id()], responses: { "204": { description: "Removed" }, ...write } }),
  },
  "/dashboard/v1/messaging/india/headers": {
    get: op("List Headers", "Registered sender identities.", { responses: { "200": list("Newest first", "IndiaHeader"), ...read } }),
    post: op("Record a Header", "Up to 11 letters and digits, without the -P/-S/-T/-G suffix a recipient sees; one category. A draft.",
      { requestBody: body("IndiaHeaderInput"), responses: { "201": ok("Recorded", "IndiaHeader"), ...write } }),
  },
  "/dashboard/v1/messaging/india/headers/{id}": {
    get: op("Get a Header", "One Header.", { parameters: [id()], responses: { "200": ok("The Header", "IndiaHeader"), ...read, "404": error("Not found") } }),
    patch: op("Change a Header draft", "Only while draft; its identity cannot change once it is a sender.",
      { parameters: [id()], requestBody: body("IndiaHeaderPatch"), responses: { "200": ok("Changed", "IndiaHeader"), ...write } }),
  },
  "/dashboard/v1/messaging/india/headers/{id}/submit": submit("Header"),
  "/dashboard/v1/messaging/india/headers/{id}/delivery": {
    post: op("Make a Header a sender",
      "Creates the Header's messaging endpoint (alphanumeric, IN, dlt_header; never a phone number) on one of the organization's provider accounts. Outbound only. Whether that provider can deliver India DLT traffic is not decided here; until one can, sends are judged in full and refused INDIA_DELIVERY_PROVIDER_REQUIRED.",
      { parameters: [id()], requestBody: body("IndiaHeaderDeliveryInput"), responses: { "200": ok("The Header, now with endpointId", "IndiaHeader"), ...write } }),
  },
  "/dashboard/v1/messaging/india/consent-templates": {
    get: op("List Consent Templates", "Consent Templates; consent facts themselves are in the consent ledger.", { responses: { "200": list("Newest first", "IndiaConsentTemplate"), ...read } }),
    post: op("Record a Consent Template", "The brand and scope a consent-seeking message names. A draft.",
      { requestBody: body("IndiaConsentTemplateInput"), responses: { "201": ok("Recorded", "IndiaConsentTemplate"), ...write } }),
  },
  "/dashboard/v1/messaging/india/consent-templates/{id}": {
    patch: op("Change a Consent Template draft", "Only while draft.",
      { parameters: [id()], requestBody: body("IndiaConsentTemplatePatch"), responses: { "200": ok("Changed", "IndiaConsentTemplate"), ...write } }),
  },
  "/dashboard/v1/messaging/india/consent-templates/{id}/submit": submit("Consent Template"),
  "/dashboard/v1/messaging/india/templates/validate": {
    post: op("Validate a template structure",
      "Whether a structure (fixed text and pre-tagged variable slots) can be registered under the rules in force, and how it measures: canonical body, fixed characters, variable count and capacity, fixed ratio, the fixed text's encoding. Writes nothing.",
      { requestBody: body("IndiaTemplateStructureInput"), responses: { "200": { description: "Problems and measures", content: { "application/json": { schema: object } } }, ...read, "422": error("Validation failed") } }),
  },
  "/dashboard/v1/messaging/india/templates": {
    get: op("List Content Templates", "Every version.",
      { parameters: [{ name: "headerId", in: "query", schema: { type: "string" } }], responses: { "200": list("Newest first", "IndiaContentTemplate"), ...read } }),
    post: op("Record a Content Template",
      "A structured draft for one Header: fixed text and pre-tagged variables (numeric, alphanumeric, url, urlott, cbn, email). Refused when the structure breaks the rules in force (INDIA_TEMPLATE_STRUCTURE_INVALID: more than three variables or contiguous variables without the recorded exception, under thirty percent fixed content, over-long variables) or its category does not match the Header's (INDIA_TEMPLATE_CATEGORY_MISMATCH).",
      { requestBody: body("IndiaContentTemplateInput"), responses: { "201": ok("Recorded", "IndiaContentTemplate"), ...write } }),
  },
  "/dashboard/v1/messaging/india/templates/{id}": {
    get: op("Get a Content Template", "One version.", { parameters: [id()], responses: { "200": ok("The template", "IndiaContentTemplate"), ...read, "404": error("Not found") } }),
    patch: op("Change a template draft", "Only while draft. Once filed its content is frozen (the database refuses any change); a change is a new version.",
      { parameters: [id()], requestBody: body("IndiaContentTemplatePatch"), responses: { "200": ok("Changed", "IndiaContentTemplate"), ...write } }),
  },
  "/dashboard/v1/messaging/india/templates/{id}/versions": {
    post: op("Start a new template version", "A draft copied from this version, superseding it once registered.",
      { parameters: [id()], responses: { "201": ok("The new version", "IndiaContentTemplate"), ...write } }),
  },
  "/dashboard/v1/messaging/india/templates/{id}/submit": submit("Content Template"),
  "/dashboard/v1/messaging/india/templates/{id}/preview": {
    post: op("Preview a template with values",
      "Renders the template exactly as a send would: each value validated against its slot and the verified whitelist, the fixed text as registered, with the encoding (GSM-7 or UCS-2) and segments. Failed slots are named by key and code, never by value. No recipient, no policy, nothing sent.",
      { parameters: [id()], requestBody: body("IndiaTemplatePreviewInput"), responses: { "200": { description: "Rendered", content: { "application/json": { schema: object } } }, ...read, "404": error("Not found") } }),
  },
  "/dashboard/v1/messaging/india/telemarketer-chains": {
    get: op("List Telemarketer chains", "With their hops.", { responses: { "200": list("Newest first", "IndiaTelemarketerChain"), ...read } }),
    post: op("Record a Telemarketer chain", "The Principal Entity's path through Telemarketers (aggregator, delivery). The policy allows at most one of each.",
      { requestBody: body("IndiaTelemarketerChainInput"), responses: { "201": ok("Recorded", "IndiaTelemarketerChain"), ...write } }),
  },
  "/dashboard/v1/messaging/india/telemarketer-chains/{id}/submit": submit("Telemarketer chain"),
  "/dashboard/v1/messaging/india/routes": {
    get: op("List routes", "Each Header sender's domestic route.", { responses: { "200": list("Newest first", "IndiaMessagingRoute"), ...read } }),
    post: op("Configure a Header's domestic route",
      "Its Principal Entity and Telemarketer chain. Starts action_required; only an Acalys operator marks it ready, on evidence. There is never an automatic international alternative.",
      { requestBody: body("IndiaRouteInput"), responses: { "201": ok("Configured", "IndiaMessagingRoute"), ...write } }),
  },
  "/dashboard/v1/messaging/india/routes/{id}": {
    patch: op("Change a route's chain", "Any change returns the route to action_required.",
      { parameters: [id()], requestBody: body("IndiaRoutePatch"), responses: { "200": ok("Changed", "IndiaMessagingRoute"), ...write } }),
  },
};

const nullableString = { type: ["string", "null"] };
const registration = { $ref: "#/components/schemas/MessagingRegistration" };
const timestamps = { createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } };
const segment = { oneOf: [
  { type: "object", additionalProperties: false, required: ["type", "value"], properties: { type: { const: "fixed" }, value: { type: "string", minLength: 1, maxLength: 2000 } } },
  { type: "object", additionalProperties: false, required: ["type", "key"], properties: { type: { const: "variable" }, key: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } } },
] };
const variable = { type: "object", additionalProperties: false, required: ["key", "tag", "maxLength"], properties: {
  key: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" }, tag: { type: "string", enum: ["numeric", "alphanumeric", "url", "urlott", "cbn", "email"] },
  maxLength: { type: "integer", minimum: 1, maximum: 500 }, label: { type: "string", maxLength: 100 },
} };
const structure = {
  segments: { type: "array", minItems: 1, maxItems: 100, items: segment },
  variables: { type: "array", maxItems: 50, items: variable },
  variableExceptionReference: { type: "string", maxLength: 200, description: "The Access Provider's recorded justification for the exception path." },
};
const templateFields = {
  category: { type: "string", enum: ["promotional", "service_implicit", "service_explicit", "transactional", "government"] },
  consentTemplateId: { type: "string", description: "Required for, and only for, service_explicit." },
  dltTemplateId: { type: "string", pattern: "^[A-Za-z0-9-]{1,64}$" },
};
const dltId = { type: "string", pattern: "^[A-Za-z0-9-]{1,64}$" };

export const INDIA_MESSAGING_SCHEMAS: Record<string, any> = {
  IndiaSubmitInput: { type: "object", additionalProperties: false, properties: { externalRegistrationId: dltId } },
  IndiaPrincipalEntity: { type: "object", properties: {
    id: { type: "string" }, legalName: { type: "string" }, principalEntityId: nullableString, entityType: nullableString, registrarAccessProvider: nullableString, registration, ...timestamps,
  } },
  IndiaPrincipalEntityInput: { type: "object", additionalProperties: false, required: ["legalName"], properties: {
    legalName: { type: "string", maxLength: 200 }, principalEntityId: { type: "string", pattern: "^[A-Za-z0-9-]{4,40}$" },
    entityType: { type: "string" }, registrarAccessProvider: { type: "string" },
  } },
  IndiaPrincipalEntityPatch: { type: "object", additionalProperties: false, properties: {
    legalName: { type: "string", maxLength: 200 }, principalEntityId: { type: "string", pattern: "^[A-Za-z0-9-]{4,40}$" },
    entityType: { type: "string" }, registrarAccessProvider: { type: "string" },
  } },
  IndiaHeader: { type: "object", properties: {
    id: { type: "string" }, principalEntityId: { type: "string" }, header: { type: "string" },
    category: { type: "string", enum: ["promotional", "service", "transactional", "government"] }, dltHeaderId: nullableString, endpointId: nullableString,
    activityState: { type: "string", enum: ["active", "temporarily_deactivated", "suspended", "blacklisted"] },
    direction: { const: "outbound_only" }, registration, ...timestamps,
  } },
  IndiaHeaderInput: { type: "object", additionalProperties: false, required: ["principalEntityId", "header", "category"], properties: {
    principalEntityId: { type: "string" }, header: { type: "string", pattern: "^[A-Za-z0-9]{1,11}$" },
    category: { type: "string", enum: ["promotional", "service", "transactional", "government"] }, dltHeaderId: dltId,
  } },
  IndiaHeaderPatch: { type: "object", additionalProperties: false, properties: {
    header: { type: "string", pattern: "^[A-Za-z0-9]{1,11}$" }, category: { type: "string", enum: ["promotional", "service", "transactional", "government"] }, dltHeaderId: dltId,
  } },
  IndiaHeaderDeliveryInput: { type: "object", additionalProperties: false, required: ["telephonyProviderAccountId"], properties: { telephonyProviderAccountId: { type: "string" } } },
  IndiaConsentTemplate: { type: "object", properties: {
    id: { type: "string" }, principalEntityId: { type: "string" }, brandName: { type: "string" }, scope: { type: "string" }, canonicalBody: nullableString,
    dltConsentTemplateId: nullableString, registration, ...timestamps,
  } },
  IndiaConsentTemplateInput: { type: "object", additionalProperties: false, required: ["principalEntityId", "brandName", "scope"], properties: {
    principalEntityId: { type: "string" }, brandName: { type: "string", maxLength: 100 }, scope: { type: "string", maxLength: 500 },
    canonicalBody: { type: "string", maxLength: 1000 }, dltConsentTemplateId: dltId,
  } },
  IndiaConsentTemplatePatch: { type: "object", additionalProperties: false, properties: {
    brandName: { type: "string", maxLength: 100 }, scope: { type: "string", maxLength: 500 }, canonicalBody: { type: "string", maxLength: 1000 }, dltConsentTemplateId: dltId,
  } },
  IndiaTemplateStructureInput: { type: "object", additionalProperties: false, required: ["segments", "variables"], properties: structure },
  IndiaContentTemplate: { type: "object", properties: {
    id: { type: "string" }, headerId: { type: "string" }, principalEntityId: { type: "string" }, consentTemplateId: nullableString, dltTemplateId: nullableString,
    category: templateFields.category, version: { type: "integer" }, supersedesTemplateId: nullableString,
    segments: structure.segments, variables: structure.variables, canonicalBody: { type: "string" }, fixedCharacters: { type: "integer" },
    variableCount: { type: "integer" }, variableCapacity: { type: "integer" }, variableExceptionReference: nullableString,
    activityState: { type: "string", enum: ["active", "temporarily_deactivated", "reactivation_pending", "suspended", "blacklisted"] },
    contentFrozen: { type: "boolean" }, contentFrozenAt: { type: ["string", "null"], format: "date-time" }, registration, ...timestamps,
  } },
  IndiaContentTemplateInput: { type: "object", additionalProperties: false, required: ["headerId", "category", "segments", "variables"], properties: {
    headerId: { type: "string" }, ...templateFields, ...structure,
  } },
  IndiaContentTemplatePatch: { type: "object", additionalProperties: false, properties: { ...templateFields, ...structure } },
  IndiaTemplatePreviewInput: { type: "object", additionalProperties: false, properties: {
    variables: { type: "object", additionalProperties: { oneOf: [{ type: "string", maxLength: 500 }, { type: "integer", minimum: 0 }] } },
  } },
  IndiaAllowedResource: { type: "object", properties: {
    id: { type: "string" }, principalEntityId: { type: "string" }, templateId: nullableString,
    kind: { type: "string", enum: ["url_domain", "url", "ott_link", "apk_link", "callback_number"] }, value: { type: "string" }, normalizedValue: { type: "string" },
    verification: { type: "string", enum: ["declared", "manual_verified", "provider_api", "revoked"] }, usable: { type: "boolean" },
  } },
  IndiaAllowedResourceInput: { type: "object", additionalProperties: false, required: ["kind", "value"], properties: {
    kind: { type: "string", enum: ["url_domain", "url", "ott_link", "apk_link", "callback_number"] }, value: { type: "string", maxLength: 2048 }, templateId: { type: "string" },
  } },
  IndiaTelemarketerChain: { type: "object", properties: {
    id: { type: "string" }, principalEntityId: { type: "string" }, chainReference: nullableString,
    hops: { type: "array", items: { type: "object", properties: {
      position: { type: "integer" }, function: { type: "string", enum: ["aggregator", "delivery"] }, telemarketerName: { type: "string" }, telemarketerRegistrationId: nullableString,
    } } },
    registration,
  } },
  IndiaTelemarketerChainInput: { type: "object", additionalProperties: false, required: ["principalEntityId", "hops"], properties: {
    principalEntityId: { type: "string" }, chainReference: { type: "string", pattern: "^[A-Za-z0-9:_.-]{1,128}$" },
    hops: { type: "array", minItems: 1, maxItems: 4, items: { type: "object", additionalProperties: false, required: ["function", "telemarketerName"], properties: {
      function: { type: "string", enum: ["aggregator", "delivery"] }, telemarketerName: { type: "string", maxLength: 200 }, telemarketerRegistrationId: dltId,
    } } },
  } },
  IndiaMessagingRoute: { type: "object", properties: {
    id: { type: "string" }, principalEntityId: { type: "string" }, endpointId: { type: "string" }, telemarketerChainId: nullableString,
    routeClass: { type: "string", enum: ["domestic", "international"] }, status: { type: "string", enum: ["draft", "action_required", "pending", "ready", "blocked"] },
    statusSource: { type: "string", enum: ["customer", "manual_verified", "provider_api"] }, verifiedAt: { type: ["string", "null"], format: "date-time" }, ...timestamps,
  } },
  IndiaRouteInput: { type: "object", additionalProperties: false, required: ["headerId"], properties: {
    headerId: { type: "string" }, telemarketerChainId: { type: "string" }, routeClass: { const: "domestic" },
  } },
  IndiaRoutePatch: { type: "object", additionalProperties: false, required: ["telemarketerChainId"], properties: { telemarketerChainId: nullableString } },
};
