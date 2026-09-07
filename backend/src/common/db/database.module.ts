import { Global, Module } from "@nestjs/common";
import { Database } from "./database.js";
import { SchemaCompatibilityService } from "./schema-compatibility.service.js";

@Global()
@Module({
  providers: [Database, SchemaCompatibilityService],
  exports: [Database, SchemaCompatibilityService],
})
export class DatabaseModule {}
