import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticatedRequest, Principal } from "../../common/http/request-context.js";
import { env } from "../../config/env.js";
import { ApiError } from "../../common/errors/api-error.js";
import { clearSessionCookie } from "./auth.cookies.js";
import { AuthService } from "./auth.service.js";

export function shouldClearSessionCookieOnAuthError(error: unknown): boolean {
  return error instanceof ApiError && error.statusCode === 401;
}

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const config = env();

    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const token = request.cookies?.[config.SESSION_COOKIE_NAME];
    try {
      (request as AuthenticatedRequest).principal = await this.auth.authenticateSession(token);
      return true;
    } catch (error) {
      // Clear the credential only when the backend has authoritatively established that the
      // session is invalid. Transient database/Redis/internal failures must preserve the cookie,
      // otherwise an outage would turn into a forced logout and destroy recoverable state.
      if (token && shouldClearSessionCookieOnAuthError(error)) clearSessionCookie(reply);
      throw error;
    }
  }
}
