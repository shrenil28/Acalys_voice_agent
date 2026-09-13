import { Module } from "@nestjs/common";
import { StructuredOutputArtifactService } from "./structured-output-artifact.service.js";
import { StructuredOutputBindingService } from "./structured-output-binding.service.js";
import { StructuredOutputSchedulingService } from "./structured-output-scheduling.service.js";

/**
 * The Structured Output services that OTHER domains need, with no execution dependencies.
 *
 * A leaf module with no imports beyond the database, and that is the point. The Assistant
 * domain needs this relationship, and the full Structured Output module needs the Assistant
 * domain transitively (through the post-call context, which reads frozen Assistant versions).
 * Keeping the relationship here breaks what would otherwise be a module cycle -- without
 * `forwardRef`, which hides the cycle rather than removing it.
 *
 * The scheduling service lives here for the same reason from the other direction: the Call
 * domain writes two rows during admission and call end, and must not acquire a dependency on
 * model execution to do it. The artifact projection is here too, because reading a Call's
 * results is a database query and should not drag an LLM client into the Call module's graph.
 */
@Module({
  providers: [StructuredOutputBindingService, StructuredOutputSchedulingService, StructuredOutputArtifactService],
  exports: [StructuredOutputBindingService, StructuredOutputSchedulingService, StructuredOutputArtifactService],
})
export class StructuredOutputBindingModule {}
