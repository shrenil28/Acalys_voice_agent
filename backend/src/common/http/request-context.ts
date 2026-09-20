import { createParamDecorator, ExecutionContext, SetMetadata } from "@nestjs/common";
import type { FastifyRequest } from "fastify";

export type OrgRole = "owner" | "admin" | "editor" | "viewer" | "billing";

export type Principal = {
  authType: "session" | "apiKey";
  actorId: string;
  userId?: string;
  sessionId?: string;
  apiKeyId?: string;
  orgId: string;
  role?: OrgRole;
  scopes: readonly string[];
  allowedAssistants?: readonly string[];
  /**
   * Whether this person has proved the address they signed up with (production readiness R3 slice 2).
   *
   * Carried on the principal because the session lookup already joins `users`, so gating costs no extra
   * query. Absent for API keys: a key is issued from inside an organization by someone who already got in,
   * and machine callers have no mailbox to prove.
   */
  emailVerified?: boolean;
  /**
   * True when this organization requires a second factor and this person has none (production readiness R3
   * slice 5). Like `emailVerified`, it is resolved during session lookup, which already reads both the user
   * and the organization, so gating costs no extra query. Absent for API keys: a key is not a person.
   */
  mfaEnrollmentRequired?: boolean;
};

export type AuthenticatedRequest = FastifyRequest & { principal: Principal };

export const CurrentPrincipal = createParamDecorator((_data: unknown, context: ExecutionContext): Principal => {
  return context.switchToHttp().getRequest<AuthenticatedRequest>().principal;
});

export const CurrentRequestId = createParamDecorator((_data: unknown, context: ExecutionContext): string => {
  return context.switchToHttp().getRequest<FastifyRequest>().id;
});

export const REQUIRED_PERMISSIONS = Symbol("required_permissions");
export const RequirePermissions = (...permissions: string[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);
