import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { PhoneNumberController } from "./phone-number.controller.js";
import { PhoneNumberService } from "./phone-number.service.js";

@Module({ imports: [AuthModule], controllers: [PhoneNumberController], providers: [PhoneNumberService] })
export class PhoneNumberModule {}
