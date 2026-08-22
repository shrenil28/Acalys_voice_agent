import { ArgumentsHost, Catch, HttpException, type ExceptionFilter } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { asEdgeRateLimitFailure } from "../security/rate-limit.js";
import { ApiError } from "./api-error.js";

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const reply = context.getResponse<FastifyReply>();
    const request = context.getRequest<FastifyRequest>();
    const requestId = request.id;

    if (exception instanceof ApiError) {
      const retryAfterSeconds = exception.details.retryAfterSeconds;
      if (exception.statusCode === 429 && typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
        void reply.header("retry-after", String(Math.ceil(retryAfterSeconds)));
      }
      void reply.status(exception.statusCode).send({
        error: {
          code: exception.code,
          message: exception.message,
          requestId,
          details: exception.details,
          ...(exception.retryable ? { retryable: true } : {}),
        },
      });
      return;
    }

    const edgeRateLimitFailure = asEdgeRateLimitFailure(exception);
    if (edgeRateLimitFailure) {
      const retryAfterSeconds = edgeRateLimitFailure.details.retryAfterSeconds;
      void reply.header("retry-after", String(retryAfterSeconds));
      void reply.status(429).send({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests.",
          requestId,
          retryable: true,
          details: { retryAfterSeconds },
        },
      });
      return;
    }

    if (exception instanceof ZodError) {
      void reply.status(422).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed.",
          requestId,
          details: {
            issues: exception.issues.map((issue) => ({
              path: issue.path.join("."),
              code: issue.code,
              message: issue.message,
            })),
          },
        },
      });
      return;
    }

    if (exception instanceof HttpException) {
      const response = exception.getResponse();
      const statusCode = exception.getStatus();
      const message = typeof response === "string"
        ? response
        : typeof response === "object" && response !== null && "message" in response
          ? String((response as { message: unknown }).message)
          : exception.message;
      void reply.status(statusCode).send({
        error: {
          code: "HTTP_ERROR",
          message,
          requestId,
          details: {},
        },
      });
      return;
    }

    console.error("UNHANDLED REQUEST ERROR:", exception);
    request.log.error({ err: exception, requestId }, "Unhandled request error");
    void reply.status(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred.",
        requestId,
        details: {},
      },
    });
  }
}
