import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AssistantModule } from "../assistants/assistant.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { DashboardAssistantImportController, PublicAssistantImportController } from "./assistant-import.controller.js";
import { AssistantImportService } from "./assistant-import.service.js";

/**
 * Importing Assistants from another platform. Its own module, depending on the Assistant domain
 * rather than living inside it: the import is an edge converter, never a second internal model.
 */
@Module({
  imports: [AuthModule, ApiKeyModule, AssistantModule],
  controllers: [DashboardAssistantImportController, PublicAssistantImportController],
  providers: [AssistantImportService],
})
export class AssistantImportModule {}
