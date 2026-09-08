import { Global, Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { Database } from "../../common/db/database.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { SecurityModule } from "../../common/security/security.module.js";
import { ProviderUsageService } from "../usage/provider-usage.service.js";
import { DeterministicEmbeddingProvider } from "./embeddings/deterministic-embedding-provider.js";
import { EmbeddingCredentialService } from "./embeddings/embedding-credential.service.js";
import { EmbeddingProvider } from "./embeddings/embedding-provider.js";
import { OpenAiEmbeddingProvider } from "./embeddings/openai-embedding-provider.js";
import { ResolvedVectorIndex } from "./index/resolved-vector-index.js";
import { VectorIndex } from "./index/vector-index.js";
import { KnowledgeBaseRetrievalService } from "./knowledge-base-retrieval.service.js";

/**
 * Knowledge Base domain services, with no HTTP surface.
 *
 * There is no Knowledge Base *resource* service here, because there is no Knowledge Base
 * resource: a Knowledge Base is a named set of file ids inside a Query Tool's
 * configuration, matching the Tools editor and Vapi's Knowledge Base V2 shape. What this
 * module owns is the embedding provider binding and retrieval over a file set.
 *
 * Split from the controller module deliberately. The ingestion worker needs the indexing
 * service and therefore this module, but it serves no requests -- and importing the
 * controllers would drag `AuthModule`, the session guards and Redis into a process whose
 * whole safety argument is that it carries none of them. That is not a hypothetical: the
 * worker refused to boot with an unresolvable `RedisService` until this split existed,
 * which is exactly the coupling being prevented.
 *
 * Global so both module trees resolve the same single {@link EmbeddingProvider} binding
 * rather than each constructing its own and risking a different choice.
 */
@Global()
@Module({
  // SecurityModule for `EncryptionService`: the ingestion worker decrypts an organization's
  // provider key in its own process, and its container carries no other route to one.
  imports: [SecurityModule],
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
              // No apiKey. This provider is a singleton shared by every organization, so a
              // key here is the deployment's own for all of them -- the defect Round 6 closes.
              // The account is resolved per request by `EmbeddingCredentialService`.
              timeoutMs: config.EMBEDDING_REQUEST_TIMEOUT_MS,
              maxResponseBytes: config.EMBEDDING_MAX_RESPONSE_BYTES,
            },
          );
        }
        return new DeterministicEmbeddingProvider(config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS);
      },
    },
    {
      provide: EmbeddingCredentialService,
      inject: [Database, EncryptionService],
      useFactory: (database: Database, encryption: EncryptionService) =>
        new EmbeddingCredentialService(database, encryption, env().OPENAI_API_KEY ?? ""),
    },
    ProviderUsageService,
    KnowledgeBaseRetrievalService,
    { provide: VectorIndex, useClass: ResolvedVectorIndex },
  ],
  exports: [
    EmbeddingProvider, EmbeddingCredentialService, ProviderUsageService,
    KnowledgeBaseRetrievalService, VectorIndex,
  ],
})
export class KnowledgeBaseCoreModule {}
