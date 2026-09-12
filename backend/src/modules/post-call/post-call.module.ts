import { Module } from "@nestjs/common";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { PostCallAnalysisContextService } from "./post-call-analysis-context.service.js";

/**
 * The canonical description of a finished Call, for everything that analyses one.
 *
 * Its own module rather than a service inside Structured Outputs, because Evals, Scorecards and
 * Simulations are the next consumers and none of them should have to depend on the Structured
 * Output domain to ask what a Call said.
 */
@Module({
  imports: [RuntimeModule],
  providers: [PostCallAnalysisContextService],
  exports: [PostCallAnalysisContextService],
})
export class PostCallModule {}
