import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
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
    (request as AuthenticatedRequest).principal = await this.auth.authenticateSession(token);
    return true;
  }
}
