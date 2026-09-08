import { Global, Module } from "@nestjs/common";
import { ProviderQuotaService } from "./provider-quota.service.js";
import { ProviderUsageService } from "./provider-usage.service.js";

/**
 * Usage recording, with no HTTP surface.
 *
 * Its own module because three separate processes record usage and no single existing module
 * is in all three trees: the API records Knowledge Base queries, the ingestion worker records
 * embeddings, and the media worker records Call duration. Hanging this off the Knowledge Base
 * module would have made the media worker import embeddings and a vector index to write one
 * accounting row.
 *
 * Global so every tree resolves the same binding rather than each constructing its own.
 */
@Global()
@Module({
  providers: [ProviderUsageService, ProviderQuotaService],
  exports: [ProviderUsageService, ProviderQuotaService],
})
export class UsageModule {}
