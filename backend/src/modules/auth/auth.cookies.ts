import type { FastifyReply } from "fastify";
import { env } from "../../config/env.js";

function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: env().NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
  };
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  reply.setCookie(env().SESSION_COOKIE_NAME, token, {
    ...baseCookieOptions(),
    expires: expiresAt,
    priority: "high",
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(env().SESSION_COOKIE_NAME, baseCookieOptions());
}
