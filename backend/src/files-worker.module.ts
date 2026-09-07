import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { DurableJobModule } from "./modules/durable-jobs/durable-job.module.js";
import { FileIngestionConsumer } from "./modules/files/ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "./modules/files/ingestion/file-ingestion.service.js";
import { ObjectStorageModule } from "./modules/files/storage/object-storage.module.js";
import { KnowledgeBaseModule } from "./modules/knowledge-bases/knowledge-base.module.js";

/**
 * The ingestion worker's container.
 *
 * Deliberately NOT `AppModule`. This process must not carry the HTTP controllers, the auth
 * guards or the session machinery: it serves no requests, and every module it does not
 * import is a surface a document-parsing process cannot expose. It also must not import
 * `RuntimeWorkerModule` -- media and ingestion are separate deployables with separate
 * failure domains, which is the whole reason PDF parsing is safe to run here.
 */
@Module({
  imports: [DatabaseModule, DurableJobModule, ObjectStorageModule, KnowledgeBaseModule],
  providers: [FileIngestionService, FileIngestionConsumer],
})
export class FilesWorkerModule {}
