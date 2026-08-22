import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { DashboardCallController, DashboardCallLogsController, PublicCallController } from "./call.controller.js";
import { CallDispatcherService } from "./call-dispatcher.service.js";
import { CallQueryService } from "./call-query.service.js";
import { CallService } from "./call.service.js";

@Module({
  imports: [AssistantModule, AuthModule, ApiKeyModule],
  controllers: [PublicCallController, DashboardCallController, DashboardCallLogsController],
  providers: [CallService, CallQueryService, CallDispatcherService],
  exports: [CallService, CallQueryService, CallDispatcherService],
})
export class CallModule {}
