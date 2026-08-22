import { api } from "./client";

export type OrgRole = "owner" | "admin" | "editor" | "viewer" | "billing";

export type AuthUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
};

export type AuthOrganization = {
  id: string;
  name: string;
  slug: string;
};

export type OrganizationMembershipSummary = AuthOrganization & {
  role: OrgRole;
};

export type SessionInfo = {
  user: AuthUser;
  organization: AuthOrganization;
  role: OrgRole;
  permissions: string[];
  organizations: OrganizationMembershipSummary[];
  session: {
    id: string;
    expiresAt: string;
    idleExpiresAt: string;
  };
};

export type BrowserSession = {
  id: string;
  organization: AuthOrganization;
  role: OrgRole;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  idleExpiresAt: string;
  current: boolean;
};

export type LoginInput = { email: string; password: string };
export type SignupInput = {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
  organizationName: string;
};

export const authApi = {
  session: () => api.get<SessionInfo>("/auth/session"),
  login: (input: LoginInput) => api.post<SessionInfo>("/auth/login", input),
  signup: (input: SignupInput) => api.post<SessionInfo>("/auth/signup", input),
  logout: () => api.post<{ ok: boolean }>("/auth/logout"),
  logoutAll: () => api.post<{ ok: boolean; revokedCount: number }>("/auth/logout-all"),
  switchOrganization: (organizationId: string) =>
    api.post<SessionInfo>("/auth/switch-organization", { organizationId }),
  createOrganization: (name: string) =>
    api.post<SessionInfo>("/auth/create-organization", { name }),
  listSessions: () => api.get<BrowserSession[]>("/auth/sessions"),
  revokeSession: (sessionId: string) =>
    api.delete<{ ok: boolean; current: boolean }>(`/auth/sessions/${encodeURIComponent(sessionId)}`),
};
