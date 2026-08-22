import { Global, Module } from "@nestjs/common";
import { EncryptionService } from "../crypto/encryption.service.js";
import { DashboardOriginGuard } from "./dashboard-origin.guard.js";

@Global()
@Module({
  providers: [EncryptionService, DashboardOriginGuard],
  exports: [EncryptionService, DashboardOriginGuard],
})
export class SecurityModule {}
