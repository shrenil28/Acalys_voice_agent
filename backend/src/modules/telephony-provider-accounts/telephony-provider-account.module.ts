import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyProviderAccountController } from "./telephony-provider-account.controller.js";
import { TelephonyProviderAccountService } from "./telephony-provider-account.service.js";

@Module({
  imports: [AuthModule],
  controllers: [TelephonyProviderAccountController],
  providers: [TelephonyProviderAccountService],
  exports: [TelephonyProviderAccountService],
})
export class TelephonyProviderAccountModule {}
