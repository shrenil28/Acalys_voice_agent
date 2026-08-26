import { Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import { RUNTIME_ROOM_ADAPTER } from "./runtime-room-adapter.js";
import { WebRuntimeAdmissionService } from "./web-runtime-admission.service.js";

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
  ],
  exports: [RUNTIME_ROOM_ADAPTER, WebRuntimeAdmissionService],
})
export class RuntimeModule {}
