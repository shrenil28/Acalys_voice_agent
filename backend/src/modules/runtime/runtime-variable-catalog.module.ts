import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { RuntimeVariableCatalogController } from "./runtime-variable-catalog.controller.js";

/**
 * The variable catalogue is a dashboard read surface, not runtime machinery.
 *
 * It lives in its own module rather than on RuntimeModule because its guards need AuthModule,
 * and RuntimeModule is imported by RuntimeWorkerModule -- which would have started AuthModule's
 * SessionReaperService interval inside every runtime worker process, sweeping the sessions
 * table from a process that has no business owning that job. The controller holds no runtime
 * state, so nothing is lost by registering it on the API application alone.
 */
@Module({
  imports: [AuthModule],
  controllers: [RuntimeVariableCatalogController],
})
export class RuntimeVariableCatalogModule {}
