import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { ToolModule } from "../tools/tool.module.js";
import { StructuredOutputBindingModule } from "../structured-outputs/structured-output-binding.module.js";
import { DashboardAssistantController, PublicAssistantController } from "./assistant.controller.js";
import { AssistantVersionController } from "./assistant-version.controller.js";
import { AssistantVersionService } from "./assistant-version.service.js";
import { AssistantService } from "./assistant.service.js";
import { AssistantToolBindingController } from "./assistant-tool-binding.controller.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { AssistantDraftService } from "./assistant-draft.service.js";
import { AssistantRuntimeResolver } from "./assistant-runtime-resolver.service.js";

@Module({
  // The binding module, not the whole Structured Output domain: `artifactPlan.structuredOutputIds`
  // and `structuredOutput.assistantIds` are two views of ONE relationship and must write through
  // one service, but the Assistant domain has no business depending on extraction execution --
  // which depends on Assistants in turn.
  imports: [AuthModule, ApiKeyModule, ToolModule, StructuredOutputBindingModule],
  controllers: [DashboardAssistantController, PublicAssistantController, AssistantVersionController, AssistantToolBindingController],
  providers: [AssistantService, AssistantVersionService, AssistantToolBindingService, AssistantDraftService, AssistantRuntimeResolver],
  exports: [AssistantService, AssistantVersionService, AssistantToolBindingService, AssistantDraftService, AssistantRuntimeResolver],
})
export class AssistantModule {}
