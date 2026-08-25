import { ArgumentsHost, Catch, HttpException, type ExceptionFilter } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { sanitizeDiagnosticMessage } from "../security/diagnostics.js";
import { asEdgeRateLimitFailure } from "../security/rate-limit.js";
import { ApiError } from "./api-error.js";

const INTERNAL_LOG_MESSAGE_LIMIT = 500;
const INTERNAL_LOG_STACK_FRAMES = 8;

/**
 * A bounded, redacted stack for server-side logs only.
 *
 * The message alone is rarely enough to locate an unexpected 5xx, and this never reaches a
 * client -- the response still carries only a generic message.
 */
function internalStack(exception: unknown): string | undefined {
  if (!(exception instanceof Error) || !exception.stack) return undefined;
  return sanitizeDiagnosticMessage(
    exception.stack.split("\n").slice(0, INTERNAL_LOG_STACK_FRAMES).join(" | "),
    { limit: 2000 },
  );
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const reply = context.getResponse<FastifyReply>();
    const request = context.getRequest<FastifyRequest>();
    const requestId = request.id;

    if (exception instanceof ApiError) {
      const isInternal = exception.statusCode >= 500;
      const publicDetails = isInternal ? {} : exception.details;
      const retryAfterSeconds = publicDetails.retryAfterSeconds;
      if (exception.statusCode === 429 && typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
        void reply.header("retry-after", String(Math.ceil(retryAfterSeconds)));
      }
      if (isInternal) {
        request.log.error({
          requestId,
          code: exception.code,
          statusCode: exception.statusCode,
          errorName: exception.name,
          message: sanitizeDiagnosticMessage(exception, { limit: INTERNAL_LOG_MESSAGE_LIMIT }),
          stack: internalStack(exception),
        }, "Internal API error");
      }
      void reply.status(exception.statusCode).send({
        error: {
          code: exception.code,
          message: isInternal ? "An unexpected error occurred." : exception.message,
          requestId,
          details: publicDetails,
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
      const isInternal = statusCode >= 500;
      const message = isInternal
        ? "An unexpected error occurred."
        : typeof response === "string"
          ? response
          : typeof response === "object" && response !== null && "message" in response
            ? String((response as { message: unknown }).message)
            : exception.message;
      if (isInternal) {
        request.log.error({
          requestId,
          statusCode,
          errorName: exception.name,
          message: sanitizeDiagnosticMessage(exception, { limit: INTERNAL_LOG_MESSAGE_LIMIT }),
          stack: internalStack(exception),
        }, "Internal HTTP exception");
      }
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

    request.log.error({
      requestId,
      errorName: exception instanceof Error ? exception.name : typeof exception,
      message: sanitizeDiagnosticMessage(exception, { limit: INTERNAL_LOG_MESSAGE_LIMIT }),
      stack: internalStack(exception),
    }, "Unhandled request error");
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
