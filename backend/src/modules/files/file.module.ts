import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { DurableJobModule } from "../durable-jobs/durable-job.module.js";
import { FileController } from "./file.controller.js";
import { FileService } from "./file.service.js";
import { FileIngestionConsumer } from "./ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "./ingestion/file-ingestion.service.js";
import { KnowledgeBaseCoreModule } from "../knowledge-bases/knowledge-base-core.module.js";
import { MalwareScannerModule } from "./scanning/malware-scanner.module.js";
import { ObjectStorageModule } from "./storage/object-storage.module.js";

@Module({
  imports: [AuthModule, DurableJobModule, ObjectStorageModule, MalwareScannerModule, KnowledgeBaseCoreModule],
  controllers: [FileController],
  providers: [FileService, FileIngestionService, FileIngestionConsumer],
  exports: [FileService, FileIngestionService, FileIngestionConsumer],
})
export class FileModule {}
