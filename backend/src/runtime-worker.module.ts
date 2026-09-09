import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { RuntimeModule } from "./modules/runtime/runtime.module.js";
import { InboundRuntimeBridgeService } from "./modules/calls/inbound/inbound-runtime-bridge.service.js";

/**
 * The media worker's container.
 *
 * `InboundRuntimeBridgeService` is declared here rather than imported from `CallModule`, which
 * carries HTTP controllers, auth guards and the session machinery a worker has no business
 * holding. It needs only the database, and it holds no state -- two instances over one database
 * are two objects, not two answers.
 */
@Module({
  imports: [DatabaseModule, RuntimeModule],
  providers: [InboundRuntimeBridgeService],
  exports: [InboundRuntimeBridgeService],
})
export class RuntimeWorkerModule {}
