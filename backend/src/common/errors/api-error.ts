export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const Errors = {
  unauthorized: (message = "Authentication required.") => new ApiError(401, "UNAUTHENTICATED", message),
  forbidden: (message = "You do not have permission to perform this action.") => new ApiError(403, "FORBIDDEN", message),
  notFound: (resource: string) => new ApiError(404, `${resource.toUpperCase()}_NOT_FOUND`, `${resource} not found.`),
  conflict: (code: string, message: string, details: Record<string, unknown> = {}) => new ApiError(409, code, message, details),
  preconditionFailed: (details: Record<string, unknown>) => new ApiError(412, "REVISION_MISMATCH", "The resource changed since it was loaded.", details),
  validation: (details: Record<string, unknown>) => new ApiError(422, "VALIDATION_ERROR", "Request validation failed.", details),
  rateLimited: () => new ApiError(429, "RATE_LIMITED", "Too many requests."),
} as const;
