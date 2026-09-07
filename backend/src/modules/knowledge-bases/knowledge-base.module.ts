import { Global, Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { AuthModule } from "../auth/auth.module.js";
import { DeterministicEmbeddingProvider } from "./embeddings/deterministic-embedding-provider.js";
import { EmbeddingProvider } from "./embeddings/embedding-provider.js";
import { OpenAiEmbeddingProvider } from "./embeddings/openai-embedding-provider.js";
import { KnowledgeBaseIndexService } from "./knowledge-base-index.service.js";
import { KnowledgeBaseRetrievalService } from "./knowledge-base-retrieval.service.js";
import { KnowledgeBaseController } from "./knowledge-base.controller.js";
import { KnowledgeBaseService } from "./knowledge-base.service.js";
import { QueryToolKnowledgeBaseController } from "./query-tool-knowledge-base.controller.js";
import { QueryToolKnowledgeBaseService } from "./query-tool-knowledge-base.service.js";

/**
 * Binds the one {@link EmbeddingProvider} this deployment uses.
 *
 * Chosen once at container build, like the object-storage binding: every consumer injects
 * the abstract class, so no service can reach a concrete provider and changing providers
 * never touches domain code. Global so the Files worker's module tree can resolve it
 * without re-declaring the factory and risking a different choice.
 */
@Global()
@Module({
  imports: [AuthModule],
  controllers: [KnowledgeBaseController, QueryToolKnowledgeBaseController],
  providers: [
    {
      provide: EmbeddingProvider,
      useFactory: (): EmbeddingProvider => {
        const config = env();
        if (config.EMBEDDING_PROVIDER === "openai") {
          return new OpenAiEmbeddingProvider(
            config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS, config.EMBEDDING_MAX_BATCH,
            {
              baseUrl: config.EMBEDDING_API_BASE_URL,
              apiKey: config.OPENAI_API_KEY,
              timeoutMs: config.EMBEDDING_REQUEST_TIMEOUT_MS,
              maxResponseBytes: config.EMBEDDING_MAX_RESPONSE_BYTES,
            },
          );
        }
        return new DeterministicEmbeddingProvider(config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS);
      },
    },
    KnowledgeBaseService,
    KnowledgeBaseIndexService,
    KnowledgeBaseRetrievalService,
    QueryToolKnowledgeBaseService,
  ],
  exports: [EmbeddingProvider, KnowledgeBaseService, KnowledgeBaseIndexService,
    KnowledgeBaseRetrievalService, QueryToolKnowledgeBaseService],
})
export class KnowledgeBaseModule {}
