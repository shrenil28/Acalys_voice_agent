import { Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { CredentialModule } from "../credentials/credential.module.js";
import { PostCallModule } from "../post-call/post-call.module.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { UsageModule } from "../usage/usage.module.js";
import {
  DashboardStructuredOutputController,
  PublicStructuredOutputController,
} from "./structured-output.controller.js";
import { CompliancePolicyController } from "./compliance-policy.controller.js";
import { CompliancePolicyService } from "./compliance-policy.service.js";
import { StructuredOutputBindingModule } from "./structured-output-binding.module.js";
import { StructuredOutputExecutor } from "./structured-output-executor.js";
import { StructuredOutputRunService } from "./structured-output-run.service.js";
import { StructuredOutputService } from "./structured-output.service.js";
import {
  DeterministicModelExecution,
  OpenAiCompatibleModelExecution,
  POST_CALL_MODEL_EXECUTION,
} from "./post-call-model-execution.boundary.js";

/**
 * The Structured Output domain: definitions, execution, and the runs that record it.
 *
 * The model-execution boundary is chosen ONCE here, from deployment configuration, so the API
 * process and the worker can never disagree about which provider answers an extraction. The
 * deterministic implementation is a test double and production refuses to boot with it; that
 * check lives in the environment schema so it fails before any traffic rather than on the
 * first real call.
 */
@Module({
  imports: [
    AuthModule,
    ApiKeyModule,
    StructuredOutputBindingModule,
    PostCallModule,
    RuntimeModule,
    CredentialModule,
    UsageModule,
  ],
  controllers: [PublicStructuredOutputController, DashboardStructuredOutputController, CompliancePolicyController],
  providers: [
    StructuredOutputService,
    CompliancePolicyService,
    StructuredOutputExecutor,
    StructuredOutputRunService,
    OpenAiCompatibleModelExecution,
    DeterministicModelExecution,
    {
      provide: POST_CALL_MODEL_EXECUTION,
      useFactory: (real: OpenAiCompatibleModelExecution, deterministic: DeterministicModelExecution) =>
        (env().STRUCTURED_OUTPUT_MODEL_EXECUTION === "openai" ? real : deterministic),
      inject: [OpenAiCompatibleModelExecution, DeterministicModelExecution],
    },
  ],
  exports: [
    StructuredOutputService,
    CompliancePolicyService,
    StructuredOutputRunService,
    StructuredOutputExecutor,
    StructuredOutputBindingModule,
  ],
})
export class StructuredOutputModule {}
