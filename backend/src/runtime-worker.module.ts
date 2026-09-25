import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { RedisModule } from "./common/redis/redis.module.js";
import { SecurityModule } from "./common/security/security.module.js";
import { RuntimeModule } from "./modules/runtime/runtime.module.js";
import { InboundRuntimeBridgeService } from "./modules/calls/inbound/inbound-runtime-bridge.service.js";
import { CallLifecycleModule } from "./modules/calls/call-lifecycle.module.js";

/**
 * The media worker's container.
 *
 * `InboundRuntimeBridgeService` is declared here rather than imported from `CallModule`, which
 * carries HTTP controllers, auth guards and the session machinery a worker has no business
 * holding. It needs only the database, and it holds no state -- two instances over one database
 * are two objects, not two answers.
 *
 * `RedisModule` and `SecurityModule` back the TTS cache (Redis storage, and the keyring its keys
 * are derived from and its entries encrypted under). Both are `@Global()`, but global only within
 * the container that registers them, so this container registers them itself -- exactly as the
 * Structured Output worker does. `DashboardOriginGuard` rides along inert: it reads configuration
 * per request, and this process serves none.
 */
@Module({
  imports: [DatabaseModule, RedisModule, SecurityModule, RuntimeModule, CallLifecycleModule],
  providers: [InboundRuntimeBridgeService],
  exports: [InboundRuntimeBridgeService],
})
export class RuntimeWorkerModule {}
