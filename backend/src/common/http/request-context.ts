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
