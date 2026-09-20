import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { ApiError } from "../../common/errors/api-error.js";
import type { AuthenticatedRequest } from "../../common/http/request-context.js";
import { env } from "../../config/env.js";
import { AuthService } from "./auth.service.js";

/**
 * Authentication failures must never clear the browser cookie from a generic guard response.
 *
 * A protected request can be in flight with the old credential while another request rotates
 * that session (organization switch/create). If the stale request returns 401 after the rotation
 * response, an unconditional Set-Cookie deletion would erase the newly installed successor
 * credential. The stale credential is already harmless because authentication rejects it.
 *
 * Cookie deletion remains explicit on logout, logout-all and current-session revocation, where
 * there is no ambiguity about which browser credential the response is intentionally removing.
 */
export function shouldClearSessionCookieOnAuthError(_error: unknown): boolean {
  return false;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Routes an unverified account may still call, even though they change something.
 *
 * Getting out, tidying one's own sessions, and proving the address are the only actions that make sense
 * before verification -- and blocking them would leave someone signed in with no way forward.
 */
const ALLOWED_WHILE_UNVERIFIED = [
  "/dashboard/v1/auth/logout",
  "/dashboard/v1/auth/logout-all",
  "/dashboard/v1/auth/sessions",
  "/dashboard/v1/auth/verify-email",
  // Changing your own password is account security, not product activity: someone who has not confirmed
  // their address yet must still be able to take their account back.
  "/dashboard/v1/auth/password",
  // Switching creates nothing: it rotates the session into an organization this person is ALREADY a member
  // of. Refusing it would strand someone who belongs to several, for no gain. Creating an organization is a
  // different matter -- that is new tenant state, so it stays refused until the address is confirmed.
  "/dashboard/v1/auth/switch-organization",
];

function isAllowedWhileUnverified(path: string): boolean {
  return ALLOWED_WHILE_UNVERIFIED.some((allowed) => path === allowed || path.startsWith(`${allowed}/`));
}

/**
 * Production readiness R3, slice 2 (owner decision, 16 September 2026): an unverified account may sign in and
 * read, and act on nothing.
 *
 * Enforced here rather than in each controller: this guard already runs on every session-authenticated route,
 * so a route added later is covered by default instead of being remembered. Reads stay open so the person can
 * see the product they signed up for while the message is on its way.
 */
export function refusalForUnverifiedEmail(principal: { authType: string; emailVerified?: boolean }, method: string, path: string): ApiError | null {
  if (principal.authType !== "session") return null;
  if (principal.emailVerified !== false) return null;
  if (!MUTATING_METHODS.has(method.toUpperCase())) return null;
  if (isAllowedWhileUnverified(path)) return null;
  return new ApiError(
    403,
    "EMAIL_NOT_VERIFIED",
    "Confirm your email address to make changes. Check your inbox, or request a new verification link.",
  );
}

/**
 * Routes that must stay open to someone who owes their organization a second factor.
 *
 * Everything needed to comply, plus the ways out. Blocking enrolment itself would be a rule nobody could
 * satisfy — signed in, refused everywhere, and unable to fix it.
 */
const ALLOWED_WHILE_MFA_MISSING = [
  "/dashboard/v1/auth/logout",
  "/dashboard/v1/auth/logout-all",
  "/dashboard/v1/auth/sessions",
  "/dashboard/v1/auth/mfa",
  "/dashboard/v1/auth/password",
  "/dashboard/v1/auth/verify-email",
  "/dashboard/v1/auth/switch-organization",
];

/**
 * Production readiness R3, slice 5: an organization may require a second factor of everyone who acts in it.
 *
 * Someone without one may still sign in and read — being locked out of a product you already paid for is a
 * worse answer than being asked to enrol — but every change waits until they do. Switching organizations
 * stays open so a member of several is not trapped in the one that imposed the rule.
 */
export function refusalForMissingMfa(
  principal: { authType: string; mfaEnrollmentRequired?: boolean },
  method: string,
  path: string,
): ApiError | null {
  if (principal.authType !== "session") return null;
  if (principal.mfaEnrollmentRequired !== true) return null;
  if (!MUTATING_METHODS.has(method.toUpperCase())) return null;
  if (ALLOWED_WHILE_MFA_MISSING.some((allowed) => path === allowed || path.startsWith(`${allowed}/`))) return null;
  return new ApiError(
    403,
    "MFA_ENROLLMENT_REQUIRED",
    "This organization requires two-factor authentication. Set it up to make changes.",
  );
}

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const config = env();
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const token = request.cookies?.[config.SESSION_COOKIE_NAME];

    // Authentication remains fail-closed. We deliberately do not mutate the cookie in the error
    // path; the thrown ApiError still produces the authoritative 401/5xx response, while avoiding
    // an out-of-order response overwriting a newer session rotation.
    const principal = await this.auth.authenticateSession(token);
    (request as AuthenticatedRequest).principal = principal;

    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    const method = request.method ?? "GET";
    const refusal = refusalForUnverifiedEmail(principal, method, path) ?? refusalForMissingMfa(principal, method, path);
    if (refusal) throw refusal;
    return true;
  }
}
