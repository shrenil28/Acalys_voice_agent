import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { SquadModule } from "../squads/squad.module.js";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import { RUNTIME_ROOM_ADAPTER } from "./runtime-room-adapter.js";
import { WebRuntimeAdmissionService } from "./web-runtime-admission.service.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";
import { RuntimeExecutionService } from "./runtime-execution.service.js";
import { RuntimeToolResolutionService } from "./runtime-tool-resolution.service.js";
import { RuntimeSquadResolutionService } from "./runtime-squad-resolution.service.js";
import { RuntimeDynamicDestinationService } from "./runtime-dynamic-destination.service.js";
import { PinnedHttpToolClient } from "./runtime-http-tool-client.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";

@Module({
  imports: [SquadModule, AssistantModule],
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
    RuntimeSquadResolutionService,
    {
      // Built by hand: the service takes an interface-typed client, which has no runtime type
      // for the container to resolve.
      provide: RuntimeDynamicDestinationService,
      inject: [AssistantRuntimeResolver],
      useFactory: (assistants: AssistantRuntimeResolver) =>
        new RuntimeDynamicDestinationService(assistants, new PinnedHttpToolClient()),
    },
  ],
  exports: [
    RUNTIME_ROOM_ADAPTER,
    WebRuntimeAdmissionService,
    RuntimeProvisioningService,
    RuntimeExecutionService,
    RuntimeToolResolutionService,
    RuntimeSquadResolutionService,
    RuntimeDynamicDestinationService,
  ],
})
export class RuntimeModule {}
