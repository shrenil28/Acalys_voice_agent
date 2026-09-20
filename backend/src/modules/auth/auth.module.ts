import { Module } from "@nestjs/common";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { EmailModule } from "../email/email.module.js";
import { AuthController } from "./auth.controller.js";
import { AuthService } from "./auth.service.js";
import { EmailVerificationService } from "./email-verification.service.js";
import { MfaService } from "./mfa/mfa.service.js";
import { PasswordResetService } from "./password-reset.service.js";
import { SessionAuthGuard } from "./session-auth.guard.js";
import { LoginAttemptLimiter } from "./login-attempt-limiter.service.js";

@Module({
  // Verification messages are queued through slice 1's outbox, in the same transaction as the signup that
  // justifies them, so this module enqueues and never sends.
  imports: [EmailModule],
  controllers: [AuthController],
  providers: [AuthService, EmailVerificationService, MfaService, PasswordResetService, SessionAuthGuard, PermissionGuard, LoginAttemptLimiter],
  exports: [AuthService, EmailVerificationService, MfaService, PasswordResetService, SessionAuthGuard, PermissionGuard],
})
export class AuthModule {}
