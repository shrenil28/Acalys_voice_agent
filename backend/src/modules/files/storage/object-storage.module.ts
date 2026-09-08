import { Global, Module } from "@nestjs/common";
import { env } from "../../../config/env.js";
import { FilesystemObjectStorage } from "./filesystem-object-storage.js";
import { ObjectStorage } from "./object-storage.js";
import { S3ObjectStorage } from "./s3-object-storage.js";

/**
 * Binds the single {@link ObjectStorage} implementation this deployment uses.
 *
 * Selected once, at container build, from configuration -- not per call site. Every
 * consumer injects the abstract class, so no service can accidentally reach a concrete
 * vendor client, and swapping the backend never touches domain code.
 */
@Global()
@Module({
  providers: [
    {
      provide: ObjectStorage,
      useFactory: (): ObjectStorage => {
        const config = env();
        if (config.FILE_STORAGE_PROVIDER === "s3") {
          return new S3ObjectStorage({
            endpoint: config.FILE_STORAGE_S3_ENDPOINT,
            region: config.FILE_STORAGE_S3_REGION,
            bucket: config.FILE_STORAGE_S3_BUCKET,
            accessKeyId: config.FILE_STORAGE_S3_ACCESS_KEY_ID,
            secretAccessKey: config.FILE_STORAGE_S3_SECRET_ACCESS_KEY,
            forcePathStyle: config.FILE_STORAGE_S3_FORCE_PATH_STYLE,
            requestTimeoutMs: config.FILE_STORAGE_REQUEST_TIMEOUT_MS,
            maxObjectBytes: config.FILE_MAX_UPLOAD_BYTES,
          });
        }
        return new FilesystemObjectStorage(config.FILE_STORAGE_FILESYSTEM_ROOT);
      },
    },
  ],
  exports: [ObjectStorage],
})
export class ObjectStorageModule {}
