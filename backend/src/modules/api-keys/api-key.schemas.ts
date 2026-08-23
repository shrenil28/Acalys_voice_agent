import { z } from "zod";

const ScopeSchema = z.enum([
  "*",
  "assistant:read",
  "assistant:write",
  "folder:read",
  "folder:write",
  "tool:read",
  "tool:write",
  "call:read",
  "call:write",
]);

export const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(ScopeSchema).min(1).max(64).default(["assistant:read", "assistant:write"]),
  allowedOrigins: z.array(z.string().trim().min(1).max(2048)).max(100).default([]),
  allowedAssistants: z.array(z.string().trim().min(1).max(100)).max(1000).default([]),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();

export const PatchApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  scopes: z.array(ScopeSchema).min(1).max(64).optional(),
  allowedOrigins: z.array(z.string().trim().min(1).max(2048)).max(100).optional(),
  allowedAssistants: z.array(z.string().trim().min(1).max(100)).max(1000).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });
