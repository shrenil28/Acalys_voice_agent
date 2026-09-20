import { z } from "zod";

/** The five roles the product already has. Invitations and role changes never invent a sixth. */
export const OrgRoleSchema = z.enum(["owner", "admin", "editor", "viewer", "billing"]);

export const InviteMemberSchema = z.object({
  email: z.string().trim().email().max(320),
  role: OrgRoleSchema,
}).strict();

export const ChangeMemberRoleSchema = z.object({
  role: OrgRoleSchema,
}).strict();

/** The raw token from the invitation message: opaque, bounded, never an identifier the caller reasons about. */
export const InvitationTokenSchema = z.object({
  token: z.string().trim().min(32).max(256),
}).strict();

export const OrganizationSecuritySchema = z.object({
  requireMfa: z.boolean(),
}).strict();

export type OrganizationSecurityInput = z.infer<typeof OrganizationSecuritySchema>;
export type InviteMemberInput = z.infer<typeof InviteMemberSchema>;
export type ChangeMemberRoleInput = z.infer<typeof ChangeMemberRoleSchema>;
export type InvitationTokenInput = z.infer<typeof InvitationTokenSchema>;
