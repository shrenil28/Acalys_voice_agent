import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { CredentialModule } from "../credentials/credential.module.js";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { StubCallTransportProvider } from "./adapters/stub-call-transport-provider.js";
import { DashboardCallFilterOptionHydrationController } from "./call-filter-option-hydration.controller.js";
import { CallFilterOptionHydrationService } from "./call-filter-option-hydration.service.js";
import { DashboardCallController, DashboardCallLogsController, PublicCallController } from "./call.controller.js";
import { CallDispatchOrchestratorService } from "./call-dispatch-orchestrator.service.js";
import { CallDispatcherService } from "./call-dispatcher.service.js";
import { CALL_TRANSPORT_PROVIDER, type CallTransportProvider } from "./call-transport-provider.js";
import { CallQueryService } from "./call-query.service.js";
import { CallSquadUniverseService } from "./call-squad-universe.service.js";
import { CallService } from "./call.service.js";
import { InboundAdmissionService } from "./inbound-admission.service.js";
import { InboundIngressService } from "./inbound/inbound-ingress.service.js";
import { CarrierWebhookService } from "./inbound/carrier-webhook.service.js";
import { InboundCallbackService } from "./inbound/inbound-callback.service.js";
import { CarrierWebhookController } from "./inbound/carrier-webhook.controller.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  UnavailableInboundTelephonyTransport,
  type InboundTelephonyTransport,
} from "./inbound/inbound-telephony-transport.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { env } from "../../config/env.js";
import { RuntimeProvisioningService } from "../runtime/runtime-provisioning.service.js";
import { LiveKitWebCallTransportProvider } from "../runtime/livekit-web-call-transport.provider.js";

@Module({
  imports: [AssistantModule, AuthModule, ApiKeyModule, RuntimeModule, CredentialModule],
  controllers: [
    PublicCallController,
    DashboardCallController,
    DashboardCallLogsController,
    DashboardCallFilterOptionHydrationController, CarrierWebhookController],
  providers: [
    CallService,
    InboundAdmissionService,
    InboundIngressService,
    CarrierWebhookService,
    {
      /**
       * The inbound media transport, `disabled` unless an operator installed one.
       *
       * `livekit-sip` has no implementation yet, so it resolves to the unavailable transport
       * too -- configuring it must not conjure a media path that does not exist. 3B.4 replaces
       * that arm with a real implementation and changes nothing else here.
       */
      provide: INBOUND_TELEPHONY_TRANSPORT,
      useFactory: (): InboundTelephonyTransport => new UnavailableInboundTelephonyTransport(),
    },
    InboundCallbackService,
    CallSquadUniverseService,
    CallQueryService,
    CallDispatcherService,
    CallFilterOptionHydrationService,
    {
      provide: CALL_TRANSPORT_PROVIDER,
      inject: [RuntimeProvisioningService],
      useFactory: (runtime: RuntimeProvisioningService) => env().RUNTIME_REALTIME_PROVIDER === "livekit"
        ? new LiveKitWebCallTransportProvider(runtime)
        : new StubCallTransportProvider(),
    },
    {
      provide: CallDispatchOrchestratorService,
      inject: [CallDispatcherService, CALL_TRANSPORT_PROVIDER],
      useFactory: (dispatcher: CallDispatcherService, transport: CallTransportProvider) =>
        new CallDispatchOrchestratorService(dispatcher, transport),
    },
  ],
  exports: [CallService, InboundAdmissionService, InboundIngressService, CallQueryService, CallDispatcherService, CallDispatchOrchestratorService, CALL_TRANSPORT_PROVIDER],
})
export class CallModule {}
