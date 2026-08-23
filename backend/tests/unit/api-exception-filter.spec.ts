import type { ArgumentsHost } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ApiExceptionFilter } from "../../src/common/errors/api-exception.filter.js";
import { edgeRateLimitResponse } from "../../src/common/security/rate-limit.js";

describe("ApiExceptionFilter edge rate-limit boundary", () => {
  it("preserves RATE_LIMITED as 429 with Retry-After and the Acalys error envelope", () => {
    const reply: any = {};
    reply.header = vi.fn(() => reply);
    reply.status = vi.fn(() => reply);
    reply.send = vi.fn(() => reply);
    const request = {
      id: "req_rate_limit_test",
      log: { error: vi.fn() },
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => reply,
        getRequest: () => request,
      }),
    } as unknown as ArgumentsHost;

    const thrown = Object.assign(new Error("Too many requests."), edgeRateLimitResponse(39_001));
    new ApiExceptionFilter().catch(thrown, host);

    expect(reply.header).toHaveBeenCalledWith("retry-after", "40");
    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply.send).toHaveBeenCalledWith({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests.",
        requestId: "req_rate_limit_test",
        retryable: true,
        details: { retryAfterSeconds: 40 },
      },
    });
    expect(request.log.error).not.toHaveBeenCalled();
  });
});
