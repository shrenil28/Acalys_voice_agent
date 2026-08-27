import { Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import { RUNTIME_ROOM_ADAPTER } from "./runtime-room-adapter.js";
import { WebRuntimeAdmissionService } from "./web-runtime-admission.service.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";
import { RuntimeExecutionService } from "./runtime-execution.service.js";
import { RuntimeToolResolutionService } from "./runtime-tool-resolution.service.js";

@Module({
  providers: [
    {
      provide: RUNTIME_ROOM_ADAPTER,
      useFactory: () => {
        const config = env();
        return config.RUNTIME_REALTIME_PROVIDER === "livekit"
          ? new LiveKitRoomAdapter(config)
          : new UnavailableRuntimeRoomAdapter();
      },
    },
    WebRuntimeAdmissionService,
    RuntimeProvisioningService,
    RuntimeExecutionService,
    RuntimeToolResolutionService,
  ],
  exports: [
    RUNTIME_ROOM_ADAPTER,
    WebRuntimeAdmissionService,
    RuntimeProvisioningService,
    RuntimeExecutionService,
    RuntimeToolResolutionService,
  ],
})
export class RuntimeModule {}
