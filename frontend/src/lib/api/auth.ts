import { api } from "./client";

export type OrgRole = "owner" | "admin" | "editor" | "viewer" | "billing";

export type AuthUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  /**
   * Whether the address has been confirmed. The server enforces the rule either way (an unconfirmed
   * account reads but changes nothing); this is here so the dashboard can say so up front instead of
   * letting a customer discover it through a refused save.
   */
  emailVerified: boolean;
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

/**
 * A login that stopped at the second factor.
 *
 * No session exists yet and no cookie was set: the password was right, and nothing else has happened.
 * The challenge is the only thing that carries forward, it is held in memory for the length of the
 * code prompt, and it expires on its own.
 */
export type MfaChallenge = { mfaRequired: true; challengeToken: string; expiresAt: string };

export type LoginResult = SessionInfo | MfaChallenge;

export function isMfaChallenge(result: LoginResult): result is MfaChallenge {
  return "mfaRequired" in result && result.mfaRequired === true;
}

export type MfaStatus = {
  enrolled: boolean;
  verifiedAt: string | null;
  backupCodesRemaining: number;
  organizationRequiresMfa: boolean;
};

/**
 * The enrolment secret, returned once and never again.
 *
 * It is held in React state for as long as the setup dialog is open and is never written to storage:
 * a shared secret in `localStorage` is a second factor that any script on the origin can read, which
 * is no second factor at all.
 */
export type MfaEnrollment = { secret: string; otpauthUri: string };

/** Recovery codes, also returned once. Same rule as the secret: shown, never stored by the browser. */
export type MfaBackupCodes = { backupCodes: string[] };

export type PasswordResetConfirmInput = { token: string; password: string };
export type PasswordChangeInput = { currentPassword: string; newPassword: string };

export const authApi = {
  session: () => api.get<SessionInfo>("/auth/session"),
  login: (input: LoginInput) => api.post<LoginResult>("/auth/login", input),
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

  /** Confirming an address from the emailed link. Public: the person clicking it may not be signed in. */
  verifyEmail: (token: string) =>
    api.post<{ ok: boolean; alreadyVerified: boolean }>("/auth/verify-email", { token }),
  resendVerification: () =>
    api.post<{ ok: boolean; alreadyVerified: boolean }>("/auth/verify-email/resend"),
  verifyEmailForDevelopment: () =>
    api.post<{ ok: boolean; alreadyVerified: boolean }>("/auth/verify-email/development"),

  /**
   * Asking for a reset link. The answer is the same for a registered address, an unknown one and a
   * disabled account, so the screen must not draw a conclusion from it either.
   */
  requestPasswordReset: (email: string) => api.post<{ ok: boolean }>("/auth/password-reset/request", { email }),
  confirmPasswordReset: (input: PasswordResetConfirmInput) =>
    api.post<{ ok: boolean }>("/auth/password-reset/confirm", input),
  changePassword: (input: PasswordChangeInput) => api.post<{ ok: boolean }>("/auth/password/change", input),

  /** The second step of a login that returned a challenge. This is the call that sets the cookie. */
  completeMfaLogin: (input: { challengeToken: string; code: string }) =>
    api.post<SessionInfo>("/auth/mfa/verify", input),
  mfaStatus: () => api.get<MfaStatus>("/auth/mfa"),
  beginMfaEnrollment: () => api.post<MfaEnrollment>("/auth/mfa/enroll"),
  confirmMfaEnrollment: (code: string) => api.post<MfaBackupCodes>("/auth/mfa/enroll/confirm", { code }),
  disableMfa: (code: string) => api.post<{ ok: boolean }>("/auth/mfa/disable", { code }),
};
