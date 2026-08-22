import { Module } from "@nestjs/common";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { AuthController } from "./auth.controller.js";
import { AuthService } from "./auth.service.js";
import { SessionAuthGuard } from "./session-auth.guard.js";
import { LoginAttemptLimiter } from "./login-attempt-limiter.service.js";
import { SessionReaperService } from "./session-reaper.service.js";

@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionAuthGuard, PermissionGuard, LoginAttemptLimiter, SessionReaperService],
  exports: [AuthService, SessionAuthGuard, PermissionGuard],
})
export class AuthModule {}
