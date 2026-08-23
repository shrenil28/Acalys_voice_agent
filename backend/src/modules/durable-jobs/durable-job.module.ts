import { Module } from "@nestjs/common";
import { DurableJobService } from "./durable-job.service.js";

@Module({
  providers: [DurableJobService],
  exports: [DurableJobService],
})
export class DurableJobModule {}
