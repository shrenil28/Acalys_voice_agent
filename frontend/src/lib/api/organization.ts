import { api } from "./client";
import type { OrgRole } from "./auth";

/**
 * Organization membership: who belongs, who may act, and who has been asked to join.
 *
 * Every rule here is the server's. The screen reflects them so a customer is not surprised -- the last
 * owner cannot be demoted, only an owner grants ownership -- but it never decides them: the same
 * request from a modified page is refused by the same code.
 */

export type OrganizationMember = {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: OrgRole;
  joinedAt: string;
};

/**
 * `pending` is the only state an invitation can still be answered in. The others are kept so an
 * administrator can see what happened to an address they invited, rather than watching rows vanish.
 */
export type InvitationState = "pending" | "accepted" | "declined" | "revoked" | "expired";

export type OrganizationInvitation = {
  id: string;
  email: string;
  role: OrgRole;
  state: InvitationState;
  invitedByUserId: string;
  expiresAt: string;
  createdAt: string;
};

export type OrganizationSecurity = { requireMfa: boolean };

export const organizationApi = {
  listMembers: (init?: { signal?: AbortSignal }) =>
    api.get<OrganizationMember[]>("/organization/members", init),
  changeMemberRole: (userId: string, role: OrgRole) =>
    api.patch<{ ok: boolean }>(`/organization/members/${encodeURIComponent(userId)}`, { role }),
  /** Answers with the number of sessions this ended, which is not the same as none. */
  removeMember: (userId: string) =>
    api.delete<{ ok: boolean; endedSessions: number }>(`/organization/members/${encodeURIComponent(userId)}`),

  listInvitations: (init?: { signal?: AbortSignal }) =>
    api.get<OrganizationInvitation[]>("/organization/invitations", init),
  /** Re-inviting an address supersedes its live invitation, so one inbox never holds two working links. */
  invite: (input: { email: string; role: OrgRole }) =>
    api.post<{ id: string }>("/organization/invitations", input),
  resendInvitation: (invitationId: string) =>
    api.post<{ id: string }>(`/organization/invitations/${encodeURIComponent(invitationId)}/resend`),
  revokeInvitation: (invitationId: string) =>
    api.delete<{ ok: boolean }>(`/organization/invitations/${encodeURIComponent(invitationId)}`),

  security: (init?: { signal?: AbortSignal }) => api.get<OrganizationSecurity>("/organization/security", init),
  /** Owner-only on the server: requiring a second factor of everyone is not an administrator's call. */
  setSecurity: (input: OrganizationSecurity) => api.patch<OrganizationSecurity>("/organization/security", input),

  /** Answering an invitation. Authorization is the token plus holding the address it was sent to. */
  acceptInvitation: (token: string) =>
    api.post<{ ok: boolean; organization: { id: string; name: string }; role: OrgRole }>("/invitations/accept", { token }),
  declineInvitation: (token: string) => api.post<{ ok: boolean }>("/invitations/decline", { token }),
};
