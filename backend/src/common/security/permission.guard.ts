import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Errors } from "../errors/api-error.js";
import { REQUIRED_PERMISSIONS, type AuthenticatedRequest } from "../http/request-context.js";
import { principalHasPermission } from "./permissions.js";

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const reflector = this.reflector || new Reflector();
    const required = reflector.getAllAndOverride<string[]>(REQUIRED_PERMISSIONS, [
      context.getHandler(),
      context.getClass(),
    ]) ?? [];
    if (required.length === 0) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.principal) throw Errors.unauthorized();
    for (const permission of required) {
      if (!principalHasPermission(request.principal, permission)) throw Errors.forbidden();
    }
    return true;
  }
}
