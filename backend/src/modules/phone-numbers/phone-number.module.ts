import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { PhoneNumberController } from "./phone-number.controller.js";
import { PhoneNumberService } from "./phone-number.service.js";
import { TelephonyProviderAccountModule } from "../telephony-provider-accounts/telephony-provider-account.module.js";

@Module({
  imports: [AuthModule, TelephonyProviderAccountModule],
  controllers: [PhoneNumberController],
  providers: [PhoneNumberService],
})
export class PhoneNumberModule {}
