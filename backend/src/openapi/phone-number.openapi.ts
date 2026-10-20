import { z } from "zod";
import { ImportPhoneNumberSchema, UpdatePhoneNumberSchema } from "../modules/phone-numbers/phone-number.schemas.js";

const response = (description: string) => ({ description, headers: { ETag: { schema: { type: "string" } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/PhoneNumberRegistration" } } } });
const error = (description: string) => ({ description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } });
const errors = { "401": error("Authentication required"), "403": error("Insufficient permissions"),
  "404": error("Number not found in the current organization"), "422": error("Validation failed") };
const common = { tags: ["Phone Numbers"], security: [{ DashboardSession: [] }] };
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const match = { name: "If-Match", in: "header", required: true, schema: { type: "string", pattern: '^"[1-9][0-9]*"$' } };

export const PHONE_NUMBER_PATHS: Record<string, any> = {
  "/dashboard/v1/phone-numbers": {
    get: { ...common, summary: "List phone number registrations", parameters: [
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 100 } },
      { name: "after", in: "query", schema: { type: "string", maxLength: 100 } },
      { name: "search", in: "query", schema: { type: "string", maxLength: 120 } },
      { name: "lifecycle", in: "query", description: "Comma-separated lifecycles to list. Absent lists every number not removed; `releasing` and `release_blocked` numbers are listed only when named. `released` is not listable.",
        schema: { type: "string", maxLength: 200, example: "releasing,release_blocked" } },
    ], responses: { ...errors, "200": { description: "Page of registrations", content: { "application/json": { schema: {
      type: "object", required: ["items", "nextCursor"], additionalProperties: false, properties: {
        items: { type: "array", items: { $ref: "#/components/schemas/PhoneNumberRegistration" } },
        nextCursor: { type: ["string", "null"] },
      },
    } } } } } },
    post: { ...common, summary: "Register provider credentials for a phone number",
      description: "Stores an organization-owned registration only when catalog/providers reports phoneNumberCapabilities.registration.available for that provider. Schema recognition is not deployment availability: a known provider without a certified adapter is refused with PHONE_NUMBER_PROVIDER_UNAVAILABLE, and optional operations such as SMS are refused unless their capability is true. A Twilio number authenticates through a telephony provider account: pass providerAccountId, or accountSid and authToken, which resolve to the organization's active account holding exactly those credentials or create one. Credentials are never stored on the number itself. The result remains requires_setup until durable telephony provisioning succeeds. Requires phone_number:write. Replays return the original safe response for 24 hours; secrets are never returned.",
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 255 } }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PhoneNumberRegistrationInput" } } } },
      responses: { ...errors, "201": response("Registered, awaiting provider routing"), "400": error("Missing Idempotency-Key"), "409": error("Duplicate number, unavailable provider operation, or idempotency conflict") },
    },
  },
  "/dashboard/v1/phone-numbers/{id}/release-retry": {
    post: { ...common, summary: "Try a blocked release again",
      description: "Accepted only while the number's lifecycle is release_blocked: Acalys stopped trying to remove its configuration from the carrier and is waiting for the owner to fix the cause (for example, credentials allowed to change the number). Clears the failure, returns the number to releasing and queues one teardown attempt. Requires phone_number:write.",
      parameters: [id],
      responses: { ...errors, "202": { description: "Release queued", content: { "application/json": { schema: { $ref: "#/components/schemas/PhoneNumberRegistration" } } } },
        "409": error("PHONE_NUMBER_RELEASE_NOT_BLOCKED: the release is already in progress") },
    },
  },
  "/dashboard/v1/phone-numbers/{id}": {
    get: { ...common, summary: "Get phone number registration", parameters: [id], responses: { ...errors, "200": response("Registration") } },
    patch: { ...common, summary: "Update phone number registration", parameters: [id, match],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PhoneNumberRegistrationUpdate" } } } },
      responses: { ...errors, "200": response("Updated"), "400": error("Invalid If-Match"), "409": error("Existing endpoint requires provider reconciliation or requested provider operation is unavailable"), "412": error("Stale revision"), "428": error("If-Match required") },
    },
    delete: { ...common, summary: "Remove unactivated registration and erase its credentials", parameters: [id, match],
      responses: { ...errors, "204": { description: "Registration removed; historical references preserved" }, "400": error("Invalid If-Match"), "409": error("Existing endpoint requires provider reconciliation"), "412": error("Stale revision"), "428": error("If-Match required") },
    },
  },
};

const importSchema = z.toJSONSchema(ImportPhoneNumberSchema, { io: "input" });
// Credential input is write-only, including in generated API explorers.
for (const variant of importSchema.oneOf ?? importSchema.anyOf ?? []) {
  for (const [name, property] of Object.entries(variant.properties ?? {})) {
    if (["accountSid", "authToken", "apiKey", "apiToken", "apiSecret", "publicKey", "authId", "inboundPassword", "outboundPassword", "signatureSecret", "sipTrunk"].includes(name)
      && typeof property === "object") {
      property.writeOnly = true;
    }
  }
}
export const PHONE_NUMBER_SCHEMAS: Record<string, any> = {
  PhoneNumberRegistrationInput: importSchema,
  PhoneNumberRegistrationUpdate: { ...z.toJSONSchema(UpdatePhoneNumberSchema, { io: "input" }), minProperties: 1 },
  PhoneNumberRegistration: {
    type: "object", additionalProperties: false,
    required: ["id", "provider", "number", "label", "smsEnabled", "smsCapability", "revision", "status", "inboundTarget",
      "fallbackDestination", "server", "hasProviderCredentials", "telephony", "providerAccountId", "lifecycle", "release", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" }, provider: { type: "string" }, number: { type: "string" }, label: { type: "string" },
      smsEnabled: { type: "boolean" }, revision: { type: "integer", minimum: 1 },
      smsCapability: {
        type: ["object", "null"], additionalProperties: false,
        required: ["available", "inbound", "outbound", "deliveryReceipts", "country", "senderClass", "registrationType", "certification"],
        description: "What SMS can do on this number, from its provider, country and sender class. available: SMS can be turned on. certification fake_tested means proven against a fake of the provider's API, not yet on the live network. Never inferred from the provider name alone.",
        properties: {
          available: { type: "boolean" }, inbound: { type: "boolean" }, outbound: { type: "boolean" }, deliveryReceipts: { type: "boolean" },
          country: { type: ["string", "null"], description: "ISO 3166-1 alpha-2, from the numbering plan." },
          senderClass: { type: "string", enum: ["long_code", "10dlc", "toll_free", "short_code", "alphanumeric", "dlt_header", "unknown"] },
          registrationType: { type: "string", enum: ["none", "a2p_10dlc", "toll_free_verification", "short_code", "india_dlt", "unknown"], description: "The registration the provider documents for this sender class and country. Acalys does not run the registration." },
          certification: { type: "string", enum: ["untested", "fake_tested", "live_verified"] },
        },
      },
      status: { type: "string", enum: ["legacy", "requires_setup"] },
      lifecycle: {
        type: "string",
        enum: ["connecting", "active", "action_required", "failing", "releasing", "release_blocked", "released", "unmanaged"],
        description: "The number's one named state, derived by Acalys from its records. connecting: being configured with the carrier. active: the carrier delivers its calls to Acalys. action_required: the owner must fix something (see telephony.failureCode). failing: Acalys could not configure it and is retrying. releasing: removed, and Acalys is removing its configuration from the carrier; calls are rejected meanwhile. release_blocked: that removal needs the owner (see release). unmanaged: an early registration without carrier credentials. Changes are published as phone_number.lifecycle_changed.",
      },
      release: {
        type: ["object", "null"], additionalProperties: false, required: ["failureCode", "retryable"],
        description: "Why an unfinished release has not completed. Null otherwise.",
        properties: {
          failureCode: { type: "string", description: "Acalys' own closed vocabulary; never carrier text." },
          retryable: { type: "boolean", description: "False: Acalys has stopped trying until the owner fixes the cause and calls release-retry." },
        },
      },
      inboundTarget: { $ref: "#/components/schemas/PhoneNumberInboundTarget" },
      fallbackDestination: { type: "string", description: "E.164 address an inbound call is forwarded to when this number cannot take it: nothing routed, the Assistant or Squad gone or unpublished, or the organization at its concurrent call limit. The forward is an outbound leg: it needs outbound calling enabled, the country allowed, and counts toward the daily outbound minutes. Refused at save time when it is this number, another of the organization's numbers, or a blocked range. Empty means the call is refused rather than transferred somewhere nobody chose." },
      server: { $ref: "#/components/schemas/PhoneNumberServer" },
      hasProviderCredentials: { type: "boolean" },
      telephony: {
        type: "object", additionalProperties: false, required: ["status", "failureCode", "routing"],
        description: "Whether the carrier will actually deliver this number's calls to Acalys, as last observed.",
        properties: {
          status: { type: "string", enum: ["not_provisioned", "pending", "ready", "requires_setup", "failed"] },
          failureCode: { type: ["string", "null"], description: "Acalys' own closed vocabulary; never carrier text." },
          routing: {
            type: "object", additionalProperties: false, required: ["sipHost", "trunkSid"],
            description: "What a customer puts in their own system for a carrier that delivers calls as SIP. Identifiers only, never secrets; null where the carrier asks for nothing. Read on GET and list; a registration or update response carries nulls.",
            properties: {
              sipHost: { type: ["string", "null"], description: "The Acalys SIP host this number's calls use (a customer's PBX dials it; an Exotel trunk points at it)." },
              trunkSid: { type: ["string", "null"], description: "The SID of the SIP trunk Acalys owns in the carrier account (Exotel's App Bazaar flow dials `sip:<trunkSid>`)." },
            },
          },
        },
      },
      providerAccountId: {
        type: ["string", "null"],
        description: "Telephony provider account whose credentials authenticate this number. Null only for a registration that still holds legacy per-number credentials awaiting migration.",
      },
      createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
    },
  },
  PhoneNumberInboundTarget: {
    description: "What answers this number. Exactly one arm, mirroring the database's mutual-exclusion constraint.",
    oneOf: [
      { type: "object", additionalProperties: false, required: ["kind"],
        properties: { kind: { type: "string", enum: ["none"] } } },
      { type: "object", additionalProperties: false, required: ["kind", "assistantId"],
        properties: { kind: { type: "string", enum: ["assistant"] }, assistantId: { type: "string" } } },
      { type: "object", additionalProperties: false, required: ["kind", "squadId"],
        properties: { kind: { type: "string", enum: ["squad"] }, squadId: { type: "string" } } },
    ],
  },
  PhoneNumberServer: {
    type: "object", additionalProperties: false,
    required: ["url", "timeoutSeconds", "credentialId", "headers", "messages", "networkPolicy"],
    description: "Where Acalys reports on calls to this number. Header values are write-only and always read back empty.",
    properties: {
      url: { type: "string", maxLength: 2048 },
      timeoutSeconds: { type: "integer", minimum: 1, maximum: 300 },
      credentialId: { type: ["string", "null"] },
      headers: { type: "array", maxItems: 25, items: {
        type: "object", additionalProperties: false, required: ["name", "value"],
        properties: {
          name: { type: "string", maxLength: 128 },
          // Sent on write, never returned: a read echoing a secret is the defect this avoids.
          value: { type: "string", maxLength: 2048, writeOnly: true },
        },
      } },
      messages: {
        type: "array", maxItems: 100, uniqueItems: true,
        items: { type: "string" },
        description: "Runtime messages this number's server receives, named by Acalys runtime message type and stored in catalog order. `runtime.tool.calls.requested` makes it the last fallback for a Function Tool that sends a tool-call envelope and has no Server URL of its own. Requires a Server URL.",
      },
      networkPolicy: { type: "object", additionalProperties: false, required: ["staticEgressEnabled"],
        properties: { staticEgressEnabled: { type: "boolean", description: "Modelled and refused while Acalys operates no fixed egress range." } } },
    },
  },
};
