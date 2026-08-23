import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { AuthenticatedRequest } from "../../common/http/request-context.js";
import { ApiKeyService } from "./api-key.service.js";

@Injectable()
export class ApiKeyAuthGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const authorization = Array.isArray(request.headers.authorization)
      ? request.headers.authorization[0]
      : request.headers.authorization;
    const origin = Array.isArray(request.headers.origin) ? request.headers.origin[0] : request.headers.origin;
    (request as AuthenticatedRequest).principal = await this.apiKeys.authenticate(authorization, origin);
    return true;
  }
}
