import { z } from "zod";
import { TELEPHONY_PROVIDERS, telephonySupports } from "../modules/telephony/providers/telephony-provider-specs.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});
const common = { tags: ["Telephony Provider Accounts"], security: [{ DashboardSession: [] }] };
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const accountResponse = (description: string) => ({
  description,
  headers: { "Cache-Control": { schema: { type: "string", example: "private, no-store" } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/TelephonyProviderAccount" } } },
});

export const TELEPHONY_PROVIDER_ACCOUNT_PATHS: Record<string, any> = {
  "/dashboard/v1/telephony/provider-accounts": {
    get: {
      ...common,
      summary: "List tenant-owned telephony provider accounts",
      description: "Returns secret-free account identities. Requires phone_number:read.",
      responses: {
        "200": {
          description: "Active carrier accounts",
          content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/TelephonyProviderAccount" } } } },
        },
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
      },
    },
    post: {
      ...common,
      summary: "Create an encrypted telephony provider account",
      description: "Checks the credentials with the carrier before storing one complete provider-specific credential document encrypted with tenant/account-bound AAD. Authoritative rejection stores nothing; an unavailable carrier is recorded as unverified. The secret is never returned.",
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateTelephonyProviderAccountRequest" } } } },
      responses: {
        "201": accountResponse("Carrier account created"),
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "409": error("Provider unavailable or duplicate active name"),
        "422": error("Invalid provider credential shape"),
      },
    },
  },
  "/dashboard/v1/telephony/provider-accounts/health": {
    get: {
      ...common,
      summary: "Health of every telephony provider account",
      description: "For each active account: its numbers by carrier state, the application Acalys owns in the carrier account, the outbound LiveKit trunk, and the inbound address trunk. Read from Acalys' own records (no carrier is called) and only closed codes are returned, never carrier text. Requires phone_number:read.",
      responses: {
        "200": {
          description: "One entry per active account",
          headers: { "Cache-Control": { schema: { type: "string", example: "private, no-store" } } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/TelephonyProviderAccountHealthList" } } },
        },
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
      },
    },
  },
  "/dashboard/v1/telephony/provider-accounts/{id}": {
    get: {
      ...common,
      summary: "Get a tenant-owned telephony provider account",
      parameters: [id],
      responses: {
        "200": accountResponse("Carrier account"),
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "404": error("Account not found in the current organization"),
      },
    },
    delete: {
      ...common,
      summary: "Delete a telephony provider account and erase its credentials",
      description: "Soft-deletes the account identity while atomically erasing its encrypted credential envelope. Refused with TELEPHONY_PROVIDER_ACCOUNT_IN_USE while any phone number references the account and has not finished carrier teardown, because the account is the only authority able to remove the carrier configuration.",
      parameters: [id],
      responses: {
        "204": { description: "Account tombstoned and credential material erased" },
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "404": error("Account not found in the current organization"),
        "409": error("Account still referenced by a phone number"),
      },
    },
  },
  "/dashboard/v1/telephony/provider-accounts/{id}/rotate": {
    post: {
      ...common,
      summary: "Replace a telephony provider account credential set",
      description: "Checks and atomically replaces the complete encrypted credential document, advancing secretVersion exactly once. Authoritative rejection leaves the current version unchanged. Superseded ciphertext is not retained.",
      parameters: [id],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RotateTelephonyProviderAccountRequest" } } } },
      responses: {
        "200": accountResponse("Carrier credentials rotated"),
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "404": error("Account not found in the current organization"),
        "409": error("Provider mismatch or concurrent credential change"),
        "422": error("Invalid shape or carrier rejected replacement credentials"),
      },
    },
  },
  "/dashboard/v1/telephony/provider-accounts/{id}/verify": {
    post: {
      ...common,
      summary: "Re-check the current carrier credentials",
      description: "Runs the provider's read-only credential probe and records the verdict only if secretVersion is still the version that was checked. Provider response bodies are never retained.",
      parameters: [id],
      responses: {
        "200": accountResponse("Carrier credential verification state updated"),
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "404": error("Account not found in the current organization"),
        "409": error("Provider unavailable or credentials changed during verification"),
        "429": error("Per-account verification probe rate limit exceeded"),
        "503": error("Credential verification is not configured"),
      },
    },
  },
};

function markCredentialFieldsWriteOnly(schema: Record<string, any>) {
  for (const variant of schema.oneOf ?? schema.anyOf ?? []) {
    const credentials = variant.properties?.credentials;
    if (!credentials || typeof credentials !== "object") continue;
    for (const property of Object.values(credentials.properties ?? {})) {
      if (property && typeof property === "object") {
        (property as Record<string, unknown>).writeOnly = true;
      }
    }
  }
  return schema;
}

export const TELEPHONY_PROVIDER_ACCOUNT_SCHEMAS: Record<string, any> = {
  CreateTelephonyProviderAccountRequest: markCredentialFieldsWriteOnly(
    z.toJSONSchema(CreateTelephonyProviderAccountSchema, { io: "input" }),
  ),
  RotateTelephonyProviderAccountRequest: markCredentialFieldsWriteOnly(
    z.toJSONSchema(RotateTelephonyProviderAccountSchema, { io: "input" }),
  ),
  TelephonyProviderAccountHealthList: {
    type: "object", additionalProperties: false, required: ["items"],
    properties: {
      items: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["accountId", "provider", "numbers", "application", "outbound", "inboundTrunk", "outboundTrunkDeclared"],
          properties: {
            accountId: { type: "string" },
            provider: { type: "string" },
            numbers: {
              type: "object", additionalProperties: false,
              required: ["total", "ready", "pending", "requiresSetup", "failed", "notProvisioned"],
              properties: Object.fromEntries(["total", "ready", "pending", "requiresSetup", "failed", "notProvisioned"].map((key) => [key, { type: "integer", minimum: 0 }])),
            },
            application: { anyOf: [{ $ref: "#/components/schemas/TelephonyProviderAccountHealthPiece" }, { type: "null" }] },
            outbound: { anyOf: [{ $ref: "#/components/schemas/TelephonyProviderAccountHealthPiece" }, { type: "null" }] },
            outboundTrunkDeclared: { type: ["boolean", "null"], description: "Whether the account declares the customer-made trunk outbound calls use (Vonage's SIP trunk); null where not applicable. A yes or no only." },
            inboundTrunk: {
              anyOf: [{ type: "object", additionalProperties: false, required: ["status"], properties: { status: { type: "string" } } }, { type: "null" }],
            },
          },
        },
      },
    },
  },
  TelephonyProviderAccountHealthPiece: {
    type: "object", additionalProperties: false, required: ["status", "failureCode"],
    properties: {
      status: { type: "string", description: "Acalys' own status word: provisioning, ready, degraded, failed, deprovisioning." },
      failureCode: { anyOf: [{ type: "string", pattern: "^[a-z][a-z0-9_:]{0,127}$" }, { type: "null" }], description: "Acalys' own closed code; never carrier text." },
    },
  },
  TelephonyProviderAccount: {
    type: "object",
    additionalProperties: false,
    required: ["id", "provider", "name", "secretVersion", "hasCredentials", "verificationStatus", "verifiedAt", "verificationCheckedAt", "verificationFailureCode", "secretRotatedAt", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" },
      // Every carrier whose accounts this deployment can hold.
      provider: { type: "string", enum: TELEPHONY_PROVIDERS.filter((entry) => telephonySupports(entry.key, "carrierAccount")).map((entry) => entry.key) },
      name: { type: "string" },
      secretVersion: { type: "integer", minimum: 1 },
      hasCredentials: { type: "boolean", const: true },
      verificationStatus: { type: "string", enum: ["unverified", "verified", "failed"] },
      verifiedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      verificationCheckedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      verificationFailureCode: { anyOf: [{ type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" }, { type: "null" }] },
      secretRotatedAt: { type: "string", format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
};
