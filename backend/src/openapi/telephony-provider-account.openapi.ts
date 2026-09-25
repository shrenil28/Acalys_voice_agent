import { z } from "zod";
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
      description: "Stores one complete provider-specific credential document encrypted with tenant/account-bound AAD. The secret is never returned. Phone numbers reference accounts by providerAccountId.",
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
      description: "Atomically replaces the complete encrypted credential document and advances secretVersion exactly once. Superseded ciphertext is not retained.",
      parameters: [id],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RotateTelephonyProviderAccountRequest" } } } },
      responses: {
        "200": accountResponse("Carrier credentials rotated"),
        "401": error("Authentication required"),
        "403": error("Insufficient permissions"),
        "404": error("Account not found in the current organization"),
        "409": error("Provider mismatch"),
        "422": error("Invalid provider credential shape"),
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
  TelephonyProviderAccount: {
    type: "object",
    additionalProperties: false,
    required: ["id", "provider", "name", "secretVersion", "hasCredentials", "secretRotatedAt", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" },
      provider: { type: "string", enum: ["twilio"] },
      name: { type: "string" },
      secretVersion: { type: "integer", minimum: 1 },
      hasCredentials: { type: "boolean", const: true },
      secretRotatedAt: { type: "string", format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
};
