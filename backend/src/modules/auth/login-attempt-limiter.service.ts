import { Inject, Injectable } from "@nestjs/common";
import { createHmac } from "node:crypto";
import { RedisService } from "../../common/redis/redis.service.js";
import { ApiError } from "../../common/errors/api-error.js";
import { env } from "../../config/env.js";

const CONSUME_ATTEMPT_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

/**
 * Distributed per-account credential-stuffing protection.
 *
 * Every login attempt consumes budget before password verification, so a burst of concurrent
 * requests cannot all race past a read-then-increment threshold. Redis keys contain only a keyed
 * HMAC pseudonym of the normalized email, so a cache leak does not expose a practical email
 * dictionary. A successful login clears the budget; unsuccessful attempts do not extend the
 * original window, limiting how long one failure window can persist.
 */
export type LoginAttemptBudget = {
  limited: boolean;
  retryAfterSeconds: number;
};

export function loginAttemptKey(emailNormalized: string, secret = env().AUTH_LOGIN_THROTTLE_KEY_SECRET): string {
  const digest = createHmac("sha256", secret || "acalys-development-login-throttle-key")
    .update(emailNormalized, "utf8")
    .digest("base64url");
  return `auth:login-attempt:v2:${digest}`;
}

@Injectable()
export class LoginAttemptLimiter {
  constructor(@Inject(RedisService) private readonly redis: RedisService) {}

  async consume(emailNormalized: string): Promise<LoginAttemptBudget> {
    try {
      const count = Number(await this.redis.client.eval(
        CONSUME_ATTEMPT_SCRIPT,
        1,
        this.key(emailNormalized),
        String(env().AUTH_LOGIN_FAILURE_WINDOW_SECONDS),
      ));
      if (!Number.isFinite(count)) throw new Error("Redis returned a non-numeric login attempt count");
      return {
        limited: count > env().AUTH_LOGIN_FAILURE_LIMIT,
        retryAfterSeconds: env().AUTH_LOGIN_FAILURE_WINDOW_SECONDS,
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        503,
        "AUTH_THROTTLE_UNAVAILABLE",
        "Authentication is temporarily unavailable.",
        {},
        true,
      );
    }
  }

  async clear(emailNormalized: string): Promise<void> {
    try {
      await this.redis.client.del(this.key(emailNormalized));
    } catch {
      // A successful password verification must not become a login failure merely because a
      // best-effort cleanup failed. The stale counter naturally expires and cannot authorize
      // anything; the global per-client limiter remains fail-closed independently.
    }
  }

  throwLimited(retryAfterSeconds = env().AUTH_LOGIN_FAILURE_WINDOW_SECONDS): never {
    throw new ApiError(
      429,
      "LOGIN_RATE_LIMITED",
      "Too many sign-in attempts. Try again later.",
      { retryAfterSeconds },
      true,
    );
  }

  private key(emailNormalized: string): string {
    return loginAttemptKey(emailNormalized);
  }
}
