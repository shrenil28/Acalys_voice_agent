import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { KnowledgeBaseCoreModule } from "./knowledge-base-core.module.js";
import { KnowledgeBaseController } from "./knowledge-base.controller.js";
import { QueryToolKnowledgeBaseController } from "./query-tool-knowledge-base.controller.js";

/**
 * The Knowledge Base HTTP surface. Imported by the API process only -- the ingestion worker
 * takes {@link KnowledgeBaseCoreModule} instead, so it never acquires auth or session code.
 */
@Module({
  imports: [AuthModule, KnowledgeBaseCoreModule],
  controllers: [KnowledgeBaseController, QueryToolKnowledgeBaseController],
})
export class KnowledgeBaseModule {}
