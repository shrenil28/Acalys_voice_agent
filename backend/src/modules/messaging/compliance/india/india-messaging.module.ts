import { Module } from "@nestjs/common";
import { MessagingComplianceModule } from "../messaging-compliance.module.js";
import { IndiaMessagingService } from "./india-messaging.service.js";

/** India messaging setup (SMS phase 4A). No HTTP and no provider: the API imports it for its controller. */
@Module({
  imports: [MessagingComplianceModule],
  providers: [IndiaMessagingService],
  exports: [IndiaMessagingService],
})
export class IndiaMessagingModule {}
