import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { AssistantFolderController } from "./folder.controller.js";
import { AssistantFolderService } from "./folder.service.js";

@Module({
  imports: [AuthModule],
  controllers: [AssistantFolderController],
  providers: [AssistantFolderService],
  exports: [AssistantFolderService],
})
export class AssistantFolderModule {}
