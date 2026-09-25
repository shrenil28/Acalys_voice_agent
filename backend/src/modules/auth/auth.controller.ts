import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { RouteConfig } from "@nestjs/platform-fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CurrentPrincipal, CurrentRequestId, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { securityClientIp } from "../../common/security/trusted-client-ip.js";
import { parseWith } from "../../common/validation/zod.js";
import { env } from "../../config/env.js";
import { clearSessionCookie, setSessionCookie } from "./auth.cookies.js";
import { CreateOrganizationSchema, LoginSchema, PasswordChangeSchema, PasswordResetConfirmSchema, PasswordResetRequestSchema, SessionIdSchema, SignupSchema, SwitchOrganizationSchema, VerifyEmailSchema, MfaCodeSchema, MfaVerifySchema } from "./auth.schemas.js";
import { EmailVerificationService } from "./email-verification.service.js";
import { MfaService } from "./mfa/mfa.service.js";
import { PasswordResetService } from "./password-reset.service.js";
import { AuthService, type AuthResult } from "./auth.service.js";
import { SessionAuthGuard } from "./session-auth.guard.js";

const SIGNUP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1_000;
const LOGIN_ROUTE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1_000;
/** Attempts are also counted per challenge; this bounds someone cycling fresh challenges. */
const MFA_VERIFY_RATE_LIMIT_MAX = 20;
const MFA_VERIFY_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1_000;
/**
 * Resending a verification link is a send-mail-to-an-address action, so it is budgeted per hour: enough for
 * someone who genuinely lost the message, not enough to use this account as a way to mail someone repeatedly.
 */
const VERIFY_RESEND_RATE_LIMIT_MAX = 5;
const VERIFY_RESEND_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1_000;
/**
 * Asking for a reset mails an address that did not ask for it, so the budget is per hour and modest. It is
 * also the lever someone would pull to find registered addresses, and a shared budget gives nothing away:
 * every caller is refused at the same point regardless of which addresses they tried.
 */
const PASSWORD_RESET_RATE_LIMIT_MAX = 5;
const PASSWORD_RESET_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1_000;
/** Completing a reset is guessing-adjacent: the token is the secret, so attempts are capped tightly. */
const PASSWORD_RESET_CONFIRM_RATE_LIMIT_MAX = 20;
const PASSWORD_RESET_CONFIRM_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1_000;

@ApiTags("Dashboard Auth")
@Controller("dashboard/v1/auth")
@UseGuards(DashboardOriginGuard)
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(EmailVerificationService) private readonly verification: EmailVerificationService,
    @Inject(PasswordResetService) private readonly passwords: PasswordResetService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  @Post("signup")
  @RouteConfig({
    rateLimit: {
      max: env().AUTH_SIGNUP_RATE_LIMIT_MAX,
      timeWindow: SIGNUP_RATE_LIMIT_WINDOW_MS,
      groupId: "auth-signup",
    },
  })
  async signup(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseWith(SignupSchema, body);
    const result = await this.auth.signup(input, requestMeta(request));
    setSessionCookie(reply, result.sessionToken, result.expiresAt);
    return presentAuth(result);
  }

  @Post("login")
  @HttpCode(200)
  @RouteConfig({ rateLimit: { max: 30, timeWindow: LOGIN_ROUTE_RATE_LIMIT_WINDOW_MS, groupId: "auth-login" } })
  async login(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseWith(LoginSchema, body);
    const result = await this.auth.login(input, requestMeta(request));
    if ("mfaRequired" in result) {
      // No cookie: the password was right, but this is not a session yet. The challenge is the only thing
      // that carries forward, and it expires on its own.
      return { mfaRequired: true, challengeToken: result.challengeToken, expiresAt: result.expiresAt.toISOString() };
    }
    setSessionCookie(reply, result.sessionToken, result.expiresAt);
    return presentAuth(result);
  }

  @Post("logout")
  @HttpCode(200)
  async logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.auth.logout(request.cookies?.[env().SESSION_COOKIE_NAME], request.id);
    clearSessionCookie(reply);
    return { ok: true };
  }

  @Post("logout-all")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async logoutAll(
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const revokedCount = await this.auth.logoutAll(principal, requestId);
    clearSessionCookie(reply);
    return { ok: true, revokedCount };
  }

  @Get("session")
  @UseGuards(SessionAuthGuard)
  async session(@CurrentPrincipal() principal: Principal) {
    return this.auth.me(principal);
  }

  @Get("sessions")
  @UseGuards(SessionAuthGuard)
  async sessions(@CurrentPrincipal() principal: Principal) {
    return this.auth.listSessions(principal);
  }

  @Delete("sessions/:sessionId")
  @UseGuards(SessionAuthGuard)
  async revokeSession(
    @Param("sessionId") sessionId: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const parsedSessionId = parseWith(SessionIdSchema, sessionId);
    const result = await this.auth.revokeSession(principal, parsedSessionId, requestId);
    if (result.current) clearSessionCookie(reply);
    return { ok: true, current: result.current };
  }

  @Post("verify-email")
  @HttpCode(200)
  async verifyEmail(@Body() body: unknown) {
    const input = parseWith(VerifyEmailSchema, body);
    const result = await this.verification.verify(input.token);
    // The same answer whether this click verified the address or a previous one already did: a second click
    // on the same link in the same inbox is not an error the customer can act on.
    return { ok: true, alreadyVerified: result.alreadyVerified };
  }

  @Post("verify-email/development")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async verifyEmailForDevelopment(@CurrentPrincipal() principal: Principal) {
    const result = await this.verification.verifyForDevelopment(principal);
    return { ok: true, alreadyVerified: result.alreadyVerified };
  }

  @Post("verify-email/resend")
  @HttpCode(202)
  @UseGuards(SessionAuthGuard)
  @RouteConfig({
    rateLimit: {
      max: VERIFY_RESEND_RATE_LIMIT_MAX,
      timeWindow: VERIFY_RESEND_RATE_LIMIT_WINDOW_MS,
      groupId: "auth-verify-resend",
    },
  })
  async resendVerification(@CurrentPrincipal() principal: Principal) {
    const result = await this.verification.resend(principal);
    // Accepted either way, and the response never says whether a message was actually queued: an already
    // verified account is not a fact worth exposing on a rate-limited route.
    return { ok: true, alreadyVerified: result.alreadyVerified };
  }

  @Post("password-reset/request")
  @HttpCode(202)
  @RouteConfig({
    rateLimit: {
      max: PASSWORD_RESET_RATE_LIMIT_MAX,
      timeWindow: PASSWORD_RESET_RATE_LIMIT_WINDOW_MS,
      groupId: "auth-password-reset",
    },
  })
  async requestPasswordReset(@Body() body: unknown, @Req() request: FastifyRequest) {
    const input = parseWith(PasswordResetRequestSchema, body);
    await this.passwords.request(input.email, { requestId: request.id });
    // Accepted, always. Whether that address has an account is not something this route will tell anyone.
    return { ok: true };
  }

  @Post("password-reset/confirm")
  @HttpCode(200)
  @RouteConfig({
    rateLimit: {
      max: PASSWORD_RESET_CONFIRM_RATE_LIMIT_MAX,
      timeWindow: PASSWORD_RESET_CONFIRM_RATE_LIMIT_WINDOW_MS,
      groupId: "auth-password-reset-confirm",
    },
  })
  async confirmPasswordReset(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseWith(PasswordResetConfirmSchema, body);
    await this.passwords.confirm(input, { requestId: request.id });
    // Every session is gone, including any this browser held: the reply clears the cookie rather than
    // leaving a credential that authenticates nothing.
    clearSessionCookie(reply);
    return { ok: true };
  }

  @Post("password/change")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async changePassword(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseWith(PasswordChangeSchema, body);
    await this.passwords.change(principal, input, { requestId: request.id });
    // The caller's own session survives; every other one is revoked.
    return { ok: true };
  }

  @Post("mfa/verify")
  @HttpCode(200)
  @RouteConfig({
    rateLimit: { max: MFA_VERIFY_RATE_LIMIT_MAX, timeWindow: MFA_VERIFY_RATE_LIMIT_WINDOW_MS, groupId: "auth-mfa-verify" },
  })
  async verifyMfa(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseWith(MfaVerifySchema, body);
    const result = await this.auth.completeMfaLogin(input.challengeToken, input.code, requestMeta(request));
    setSessionCookie(reply, result.sessionToken, result.expiresAt);
    return presentAuth(result);
  }

  @Get("mfa")
  @UseGuards(SessionAuthGuard)
  async mfaStatus(@CurrentPrincipal() principal: Principal) {
    return this.mfa.status(principal);
  }

  @Post("mfa/enroll")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @UseGuards(SessionAuthGuard)
  async beginMfaEnrollment(@CurrentPrincipal() principal: Principal) {
    // The secret is in this response and nowhere else: no route returns it again.
    return this.mfa.beginEnrollment(principal);
  }

  @Post("mfa/enroll/confirm")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @UseGuards(SessionAuthGuard)
  async confirmMfaEnrollment(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(MfaCodeSchema, body);
    // The recovery codes are shown once, here.
    return this.mfa.confirmEnrollment(principal, input.code, requestId);
  }

  @Post("mfa/disable")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async disableMfa(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(MfaCodeSchema, body);
    await this.mfa.disable(principal, input.code, requestId);
    return { ok: true };
  }

  @Post("create-organization")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async createOrganization(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateOrganizationSchema, body);
    const result = await this.auth.createOrganization(principal, input.name, requestMeta(request));
    setSessionCookie(reply, result.sessionToken, result.expiresAt);
    return presentAuth(result);
  }

  @Post("switch-organization")
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  async switchOrganization(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(SwitchOrganizationSchema, body);
    const result = await this.auth.switchOrganization(principal, input, requestMeta(request));
    setSessionCookie(reply, result.sessionToken, result.expiresAt);
    return presentAuth(result);
  }
}

function requestMeta(request: FastifyRequest) {
  return {
    ip: securityClientIp(request),
    userAgent: request.headers["user-agent"],
    requestId: request.id,
  };
}

/** Strips everything the browser must not see: the raw token lives in the cookie, never in the body. */
function presentAuth(result: AuthResult) {
  const { sessionToken: _sessionToken, expiresAt: _expiresAt, principal: _principal, ...safe } = result;
  return safe;
}
