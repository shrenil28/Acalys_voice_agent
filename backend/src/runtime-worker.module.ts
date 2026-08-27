import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { RuntimeModule } from "./modules/runtime/runtime.module.js";

@Module({ imports: [DatabaseModule, RuntimeModule] })
export class RuntimeWorkerModule {}
