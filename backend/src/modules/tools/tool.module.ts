import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ToolController } from "./tool.controller.js";
import { ToolVersionController } from "./tool-version.controller.js";
import { ToolVersionService } from "./tool-version.service.js";
import { ToolService } from "./tool.service.js";

@Module({
  imports: [AuthModule],
  controllers: [ToolController, ToolVersionController],
  providers: [ToolService, ToolVersionService],
  exports: [ToolService, ToolVersionService],
})
export class ToolModule {}
