import { CallTransferService } from "../telephony/transfer/call-transfer.service.js";
import { RuntimeMediaReleaseService } from "./runtime-media-release.service.js";
import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { DurableJobModule } from "../durable-jobs/durable-job.module.js";
import { SquadModule } from "../squads/squad.module.js";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import { RUNTIME_ROOM_ADAPTER } from "./runtime-room-adapter.js";
import { RuntimeProviderSecretsService } from "./runtime-provider-secrets.service.js";
import { WebRuntimeAdmissionService } from "./web-runtime-admission.service.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";
import { RuntimeExecutionService } from "./runtime-execution.service.js";
import { UsageModule } from "../usage/usage.module.js";
import { LiveKitProjectResolver } from "./livekit-project-resolver.service.js";
import { LiveKitRoomAdapterFactory } from "./livekit-room-adapter.factory.js";
import { OutboundDialService } from "../telephony/outbound/outbound-dial.service.js";
import { RuntimeToolResolutionService } from "./runtime-tool-resolution.service.js";
import { RuntimeSquadResolutionService } from "./runtime-squad-resolution.service.js";
import { RuntimeDynamicDestinationService } from "./runtime-dynamic-destination.service.js";
import { PinnedHttpToolClient } from "./runtime-http-tool-client.js";
import { parseStaticEgressConfiguration } from "../../common/security/static-egress.js";
import { TOOL_EXECUTION_HTTP_CLIENT, ToolExecutionService } from "./tool-execution.service.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { RecordingCoordinatorService } from "./recording/recording-coordinator.service.js";
import { RecordingReconciliationService } from "./recording/recording-reconciliation.service.js";
import { RUNTIME_RECORDING_PROVIDER, UnavailableRecordingProvider } from "./recording/recording-provider.js";
import { RECORDING_STORAGE, UnavailableRecordingStorage } from "./recording/recording-storage.js";
import { TranscriptCaptureService } from "./transcript/transcript-capture.service.js";
import { LogCaptureService } from "./logging/log-capture.service.js";
import { ArtifactHistorySelectorService } from "./context-history/artifact-history-selector.service.js";
import { ContextSnapshotService } from "./context-history/context-snapshot.service.js";
import { ArrivalFreezeService } from "./arrivals/arrival-freeze.service.js";
import { DynamicUniverseFreezeService } from "./arrivals/dynamic-universe-freeze.service.js";
import { CanonicalActiveMemberService } from "./effective-member/canonical-active-member.service.js";
import { RecordingRestatementService } from "./recording/recording-restatement.service.js";
import { CallArtifactHistoryResolutionService } from "./context-history/call-artifact-history-resolution.service.js";
import { CallLifecycleModule } from "../calls/call-lifecycle.module.js";

@Module({
  imports: [SquadModule, AssistantModule, DurableJobModule, UsageModule, CallLifecycleModule],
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
    {
      /**
       * There is NO production recording storage in this build, so the unavailable
       * implementation is the only one the container can produce.
       *
       * A test double is never substituted here. If it were, a deployment with recording
       * enabled and no sink would appear to work and would report recordings nobody could
       * ever retrieve. Tests compose the deterministic implementations explicitly instead.
       */
      provide: RECORDING_STORAGE,
      useFactory: () => new UnavailableRecordingStorage(),
    },
    {
      // Egress cannot be started without somewhere to write, so the recorder is unavailable
      // for exactly as long as storage is. The two are wired separately so 4A.2 can replace
      // one without touching the other.
      provide: RUNTIME_RECORDING_PROVIDER,
      useFactory: () => new UnavailableRecordingProvider(),
    },
    RecordingCoordinatorService,
    RecordingReconciliationService,
    TranscriptCaptureService,
    LogCaptureService,
    ArtifactHistorySelectorService,
    ContextSnapshotService,
    ArrivalFreezeService,
    DynamicUniverseFreezeService,
    CanonicalActiveMemberService,
    RecordingRestatementService,
    CallArtifactHistoryResolutionService,
    WebRuntimeAdmissionService,
    RuntimeProviderSecretsService,
    RuntimeProvisioningService,
    LiveKitProjectResolver,
    LiveKitRoomAdapterFactory,
    OutboundDialService,
    RuntimeExecutionService,
    RuntimeToolResolutionService,
    RuntimeSquadResolutionService,
    {
      // The same pinned client, egress configuration included, that a live Tool call uses.
      provide: TOOL_EXECUTION_HTTP_CLIENT,
      useFactory: () => {
        const config = env();
        return new PinnedHttpToolClient(parseStaticEgressConfiguration({
          proxyUrl: config.OUTBOUND_STATIC_EGRESS_PROXY_URL,
          advertisedPublicAddresses: config.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
        }));
      },
    },
    ToolExecutionService,
    RuntimeMediaReleaseService,
    CallTransferService,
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
    OutboundDialService,
    RUNTIME_ROOM_ADAPTER,
    RECORDING_STORAGE,
    RUNTIME_RECORDING_PROVIDER,
    RecordingCoordinatorService,
    RecordingReconciliationService,
    TranscriptCaptureService,
    LogCaptureService,
    ArtifactHistorySelectorService,
    ContextSnapshotService,
    ArrivalFreezeService,
    DynamicUniverseFreezeService,
    CanonicalActiveMemberService,
    RecordingRestatementService,
    CallArtifactHistoryResolutionService,
    WebRuntimeAdmissionService,
    RuntimeProviderSecretsService,
    RuntimeProvisioningService,
    RuntimeMediaReleaseService,
    CallTransferService,
    RuntimeExecutionService,
    RuntimeToolResolutionService,
    RuntimeSquadResolutionService,
    RuntimeDynamicDestinationService,
    ToolExecutionService,
  ],
})
export class RuntimeModule {}
