import { z } from "zod";
import { normalizeAllowedOrigin } from "./api-key-origin-policy.js";

const ScopeSchema = z.enum([
  "*",
  "assistant:read",
  "assistant:write",
  "squad:read",
  "squad:write",
  "folder:read",
  "folder:write",
  "tool:read",
  "tool:write",
  "call:read",
  "call:write",
  "campaign:read",
  "campaign:write",
  "structured_output:read",
  "structured_output:write",
]);

const ApiKeyOriginSchema = z.string().trim().min(1).max(2048).superRefine((value, context) => {
  if (normalizeAllowedOrigin(value) === null) {
    context.addIssue({
      code: "custom",
      message: "Origin must be '*' or an http(s) browser origin containing only scheme, host, and optional port.",
    });
  }
}).transform((value) => normalizeAllowedOrigin(value)!);

export const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(ScopeSchema).min(1).max(64).default(["assistant:read", "assistant:write"]),
  allowedOrigins: z.array(ApiKeyOriginSchema).max(100).default([]),
  allowedAssistants: z.array(z.string().trim().min(1).max(100)).max(1000).default([]),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();

export const PatchApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  scopes: z.array(ScopeSchema).min(1).max(64).optional(),
  allowedOrigins: z.array(ApiKeyOriginSchema).max(100).optional(),
  allowedAssistants: z.array(z.string().trim().min(1).max(100)).max(1000).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });
