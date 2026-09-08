import { env } from "../../config/env.js";
import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { DurableJobModule } from "../durable-jobs/durable-job.module.js";
import { FileController } from "./file.controller.js";
import { FileService } from "./file.service.js";
import { FileIngestionConsumer } from "./ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "./ingestion/file-ingestion.service.js";
import { WebsiteFetcher } from "./ingestion/website/website-fetcher.js";
import { KnowledgeBaseCoreModule } from "../knowledge-bases/knowledge-base-core.module.js";
import { MalwareScannerModule } from "./scanning/malware-scanner.module.js";
import { ObjectStorageModule } from "./storage/object-storage.module.js";

@Module({
  imports: [AuthModule, DurableJobModule, ObjectStorageModule, MalwareScannerModule, KnowledgeBaseCoreModule],
  controllers: [FileController],
  providers: [
    FileService, FileIngestionService, FileIngestionConsumer,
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
  exports: [FileService, FileIngestionService, FileIngestionConsumer],
})
export class FileModule {}
