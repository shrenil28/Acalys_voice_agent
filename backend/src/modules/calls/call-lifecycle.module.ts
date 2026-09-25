import { Module } from "@nestjs/common";
import { StructuredOutputBindingModule } from "../structured-outputs/structured-output-binding.module.js";
import { CallLifecycleService } from "./call-lifecycle.service.js";

/** Lightweight Call lifecycle boundary for API and worker containers. */
@Module({
  imports: [StructuredOutputBindingModule],
  providers: [CallLifecycleService],
  exports: [CallLifecycleService],
})
export class CallLifecycleModule {}
