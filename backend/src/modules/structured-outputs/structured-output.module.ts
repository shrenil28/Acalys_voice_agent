import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import {
  DashboardStructuredOutputController,
  PublicStructuredOutputController,
} from "./structured-output.controller.js";
import { StructuredOutputBindingService } from "./structured-output-binding.service.js";
import { StructuredOutputService } from "./structured-output.service.js";

/**
 * The Structured Output domain.
 *
 * The binding service is exported because the Assistant domain writes the same relationship
 * from the other direction (`artifactPlan.structuredOutputIds`), and a second implementation
 * of that relationship is exactly what would let the two API views drift apart.
 */
@Module({
  imports: [AuthModule, ApiKeyModule],
  controllers: [PublicStructuredOutputController, DashboardStructuredOutputController],
  providers: [StructuredOutputService, StructuredOutputBindingService],
  exports: [StructuredOutputService, StructuredOutputBindingService],
})
export class StructuredOutputModule {}
