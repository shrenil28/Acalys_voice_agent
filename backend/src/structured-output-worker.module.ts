import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { RedisModule } from "./common/redis/redis.module.js";
import { SecurityModule } from "./common/security/security.module.js";
import { StructuredOutputModule } from "./modules/structured-outputs/structured-output.module.js";
import { StructuredOutputWorkerConsumer } from "./modules/structured-outputs/structured-output-worker.consumer.js";

/**
 * The Structured Output worker's container.
 *
 * Not `AppModule`: this process serves no requests, registers no HTTP server and no routes, and
 * nothing in it is reachable from the network.
 *
 * It imports the whole Structured Output domain deliberately, exactly as the Campaign worker
 * imports the Call domain: extraction here must be the SAME executor, context and persistence
 * the preview and rerun APIs use. A leaner worker would mean a second way to run an extraction,
 * which is the thing this design exists to prevent.
 *
 * `SecurityModule` is imported for the same reason and is NOT optional. It is `@Global()`, but
 * global only means "visible everywhere in the container that registered it" -- a second
 * container registers nothing by inheritance. The Structured Output domain reaches `ToolService`
 * transitively (an Assistant's frozen snapshot carries its Tools), and that service takes
 * `EncryptionService` from this module. Without it the process dies at boot with a dependency
 * error naming `ToolService`, which points nowhere near the actual omission.
 */
@Module({
  imports: [DatabaseModule, RedisModule, SecurityModule, StructuredOutputModule],
  providers: [StructuredOutputWorkerConsumer],
})
export class StructuredOutputWorkerModule {}
