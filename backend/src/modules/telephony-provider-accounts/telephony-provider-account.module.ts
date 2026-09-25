import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyProviderAccountController } from "./telephony-provider-account.controller.js";
import { TelephonyProviderAccountMigrationService } from "./telephony-provider-account-migration.service.js";
import { TelephonyProviderAccountService } from "./telephony-provider-account.service.js";

@Module({
  imports: [AuthModule],
  controllers: [TelephonyProviderAccountController],
  providers: [TelephonyProviderAccountService, TelephonyProviderAccountMigrationService],
  exports: [TelephonyProviderAccountService],
})
export class TelephonyProviderAccountModule {}
