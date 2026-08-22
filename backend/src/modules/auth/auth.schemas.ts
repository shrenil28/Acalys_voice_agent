import { z } from "zod";

export const SignupSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(12).max(256),
  firstName: z.string().trim().max(80).default(""),
  lastName: z.string().trim().max(80).default(""),
  organizationName: z.string().trim().min(1).max(120),
}).strict();

export const LoginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(256),
}).strict();

export const SwitchOrganizationSchema = z.object({
  organizationId: z.string().trim().min(1).max(160),
}).strict();

export const CreateOrganizationSchema = z.object({
  name: z.string().trim().min(1, "Organization name is required.").max(120),
}).strict();

export const SessionIdSchema = z.string().regex(/^sess_[0-9a-hjkmnp-tv-z]{26}$/, "Invalid session id.");

export type SignupInput = z.infer<typeof SignupSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type SwitchOrganizationInput = z.infer<typeof SwitchOrganizationSchema>;
export type CreateOrganizationInput = z.infer<typeof CreateOrganizationSchema>;
