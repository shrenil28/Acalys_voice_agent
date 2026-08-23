import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { ToolModule } from "../tools/tool.module.js";
import { DashboardAssistantController, PublicAssistantController } from "./assistant.controller.js";
import { AssistantVersionController } from "./assistant-version.controller.js";
import { AssistantVersionService } from "./assistant-version.service.js";
import { AssistantService } from "./assistant.service.js";
import { AssistantToolBindingController } from "./assistant-tool-binding.controller.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { AssistantDraftService } from "./assistant-draft.service.js";
import { AssistantRuntimeResolver } from "./assistant-runtime-resolver.service.js";

@Module({
  imports: [AuthModule, ApiKeyModule, ToolModule],
  controllers: [DashboardAssistantController, PublicAssistantController, AssistantVersionController, AssistantToolBindingController],
  providers: [AssistantService, AssistantVersionService, AssistantToolBindingService, AssistantDraftService, AssistantRuntimeResolver],
  exports: [AssistantService, AssistantVersionService, AssistantToolBindingService, AssistantDraftService, AssistantRuntimeResolver],
})
export class AssistantModule {}
