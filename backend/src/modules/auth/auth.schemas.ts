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

/**
 * A code from an authenticator app, or a recovery code. Both arrive in the same field: which one it is is
 * the server's business, and asking the customer to classify it would be asking them to debug the login.
 */
export const MfaCodeSchema = z.object({
  code: z.string().trim().min(6).max(32),
}).strict();

export const MfaVerifySchema = z.object({
  challengeToken: z.string().trim().min(32).max(256),
  code: z.string().trim().min(6).max(32),
}).strict();

export const SessionIdSchema = z.string().regex(/^sess_[0-9a-hjkmnp-tv-z]{26}$/, "Invalid session id.");

/**
 * The raw verification token from the emailed link. Bounded so an oversized value is refused before it is
 * hashed and looked up; the token itself is opaque hex, never an identifier the caller can reason about.
 */
/**
 * Asking for a reset link. The answer never depends on whether the address exists, so this shape carries
 * nothing else: anything the caller could vary would become a way to tell registered addresses apart.
 */
export const PasswordResetRequestSchema = z.object({
  email: z.string().trim().email().max(320),
}).strict();

/** Completing a reset. The password rules are signup's rules: one standard, not two. */
export const PasswordResetConfirmSchema = z.object({
  token: z.string().trim().min(32).max(256),
  password: z.string().min(12).max(256),
}).strict();

/**
 * Changing a password while signed in. The current password is required: a session alone is a weaker proof
 * than knowing the password, and an unattended browser must not be enough to lock the owner out.
 */
export const PasswordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(12).max(256),
}).strict();

export const VerifyEmailSchema = z.object({
  token: z.string().trim().min(32).max(256),
}).strict();

export type SignupInput = z.infer<typeof SignupSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type SwitchOrganizationInput = z.infer<typeof SwitchOrganizationSchema>;
export type CreateOrganizationInput = z.infer<typeof CreateOrganizationSchema>;
export type PasswordResetRequestInput = z.infer<typeof PasswordResetRequestSchema>;
export type PasswordResetConfirmInput = z.infer<typeof PasswordResetConfirmSchema>;
export type PasswordChangeInput = z.infer<typeof PasswordChangeSchema>;
export type MfaCodeInput = z.infer<typeof MfaCodeSchema>;
export type MfaVerifyInput = z.infer<typeof MfaVerifySchema>;
