import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { parseStaticEgressConfiguration } from "./common/security/static-egress.js";
import { SecurityModule } from "./common/security/security.module.js";
import { env } from "./config/env.js";
import { LogCaptureService } from "./modules/runtime/logging/log-capture.service.js";
import { PinnedHttpToolClient } from "./modules/runtime/runtime-http-tool-client.js";
import { RuntimeToolResolutionService } from "./modules/runtime/runtime-tool-resolution.service.js";
import { TOOL_EXECUTION_HTTP_CLIENT, ToolExecutionService } from "./modules/runtime/tool-execution.service.js";
import { ToolExecutionWorkerConsumer } from "./modules/runtime/tool-execution-worker.consumer.js";

/**
 * The tool-execution worker's container.
 *
 * Not `AppModule`: this process serves no requests and nothing in it is reachable from the network.
 * It holds exactly what dispatching an accepted execution needs -- the SAME resolver the live runtime
 * uses (so the destination route, subscription and URL-hash revalidation and destination-scoped
 * authentication apply unchanged), the same pinned HTTP client, and the Call log producer.
 *
 * `SecurityModule` is NOT optional: `@Global()` only reaches the container that registers it, and the
 * resolver and executor both take `EncryptionService` from it.
 */
@Module({
  imports: [DatabaseModule, SecurityModule],
  providers: [
    RuntimeToolResolutionService,
    LogCaptureService,
    {
      provide: TOOL_EXECUTION_HTTP_CLIENT,
      useFactory: () => {
        const config = env();
        return new PinnedHttpToolClient(parseStaticEgressConfiguration({
          proxyUrl: config.OUTBOUND_STATIC_EGRESS_PROXY_URL,
          advertisedPublicAddresses: config.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
        }));
      },
    },
    ToolExecutionService,
    ToolExecutionWorkerConsumer,
  ],
})
export class ToolExecutionWorkerModule {}
