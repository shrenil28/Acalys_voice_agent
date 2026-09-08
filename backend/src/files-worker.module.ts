import { env } from "./config/env.js";
import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { DurableJobModule } from "./modules/durable-jobs/durable-job.module.js";
import { FileIngestionConsumer } from "./modules/files/ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "./modules/files/ingestion/file-ingestion.service.js";
import { WebsiteFetcher } from "./modules/files/ingestion/website/website-fetcher.js";
import { MalwareScannerModule } from "./modules/files/scanning/malware-scanner.module.js";
import { ObjectStorageModule } from "./modules/files/storage/object-storage.module.js";
import { KnowledgeBaseCoreModule } from "./modules/knowledge-bases/knowledge-base-core.module.js";
import { UsageModule } from "./modules/usage/usage.module.js";

/**
 * The ingestion worker's container.
 *
 * Deliberately NOT `AppModule`. This process must not carry the HTTP controllers, the auth
 * guards or the session machinery: it serves no requests, and every module it does not
 * import is a surface a document-parsing process cannot expose. It also must not import
 * `RuntimeWorkerModule` -- media and ingestion are separate deployables with separate
 * failure domains, which is the whole reason PDF parsing is safe to run here.
 *
 * `KnowledgeBaseCoreModule`, not `KnowledgeBaseModule`: the latter declares the controllers
 * and therefore imports `AuthModule`, which needs Redis and the session machinery. Importing
 * it here made the worker fail to boot on an unresolvable `RedisService` -- the container
 * refusing exactly the coupling this process is supposed to avoid.
 */
@Module({
  imports: [DatabaseModule, DurableJobModule, ObjectStorageModule, MalwareScannerModule, KnowledgeBaseCoreModule, UsageModule],
  providers: [
    FileIngestionService, FileIngestionConsumer,
    {
      provide: WebsiteFetcher,
      /**
       * HTTPS-only in production; `http` permitted elsewhere so the deterministic fixture
       * server the tests crawl can be plain HTTP without a local certificate authority. The
       * policy is decided HERE, at wiring, so a reader can see in one place whether plaintext
       * is possible on this deployment.
       */
      useFactory: (): WebsiteFetcher => {
        const config = env();
        return new WebsiteFetcher(
          config.NODE_ENV === "production" ? "https-only" : "https-or-http",
          {
            maxBytes: config.WEBSITE_MAX_PAGE_BYTES,
            timeoutMs: config.WEBSITE_FETCH_TIMEOUT_MS,
            maxRedirects: config.WEBSITE_MAX_REDIRECTS,
          },
        );
      },
    },
  ],
})
export class FilesWorkerModule {}
