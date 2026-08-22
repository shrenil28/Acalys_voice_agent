import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Errors } from "../errors/api-error.js";
import { env } from "../../config/env.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isDashboardOriginAllowed(
  method: string,
  origin: string | undefined,
  nodeEnv: "development" | "test" | "production",
  dashboardOrigin: string,
): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  if (nodeEnv !== "production") return true;
  return origin === dashboardOrigin;
}

/**
 * Cookie-authenticated dashboard mutations need a CSRF boundary in addition to SameSite.
 * In production, every unsafe browser request must carry the exact configured dashboard
 * Origin. Public API-key routes do not use this guard.
 *
 * Test/development deliberately allow non-browser clients without Origin so integration
 * tests and local curl workflows remain ergonomic. CORS still controls browser access.
 */
@Injectable()
export class DashboardOriginGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const config = env();
    if (!isDashboardOriginAllowed(request.method, request.headers.origin, config.NODE_ENV, config.DASHBOARD_ORIGIN)) {
      throw Errors.forbidden("Cross-site dashboard mutation rejected.");
    }
    return true;
  }
}
