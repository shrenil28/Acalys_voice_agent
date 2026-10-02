import { RuntimeMediaReleaseService } from "../runtime/runtime-media-release.service.js";
import { OutboundDialService } from "../telephony/outbound/outbound-dial.service.js";
import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistants/assistant.module.js";
import { StructuredOutputBindingModule } from "../structured-outputs/structured-output-binding.module.js";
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
import { InboundFallbackService } from "./inbound/inbound-fallback.service.js";
import { CarrierWebhookService } from "./inbound/carrier-webhook.service.js";
import { CarrierEventLedgerService } from "./inbound/carrier-event-ledger.service.js";
import { CarrierWebhookNonceService } from "./inbound/carrier-webhook-nonce.service.js";
import { CarrierCallFactsService } from "../telephony/carrier-call-facts.service.js";
import { InboundCallbackService } from "./inbound/inbound-callback.service.js";
import { InboundRuntimeBridgeService } from "./inbound/inbound-runtime-bridge.service.js";
import { TrunkFirstAdmissionService } from "./inbound/trunk-first-admission.service.js";
import { CarrierWebhookController } from "./inbound/carrier-webhook.controller.js";
import { TelnyxCarrierEventsController } from "./inbound/telnyx-carrier-events.controller.js";
import { PlivoCarrierEventsController } from "./inbound/plivo-carrier-events.controller.js";
import { VobizCarrierEventsController } from "./inbound/vobiz-carrier-events.controller.js";
import { CloudonixCarrierEventsController } from "./inbound/cloudonix-carrier-events.controller.js";
import { VonageCarrierEventsController } from "./inbound/vonage-carrier-events.controller.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  selectInboundTelephonyTransport,
  type InboundTelephonyTransport,
} from "./inbound/inbound-telephony-transport.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { TelephonyModule } from "../telephony/telephony.module.js";
import { LiveKitSipInboundTransport } from "../telephony/livekit-sip-inbound.transport.js";
import { env } from "../../config/env.js";
import { RuntimeProvisioningService } from "../runtime/runtime-provisioning.service.js";
import { LiveKitWebCallTransportProvider } from "../runtime/livekit-web-call-transport.provider.js";
import { CallLifecycleModule } from "./call-lifecycle.module.js";

@Module({
  imports: [AssistantModule, AuthModule, ApiKeyModule, RuntimeModule, CredentialModule, TelephonyModule, StructuredOutputBindingModule, CallLifecycleModule],
  controllers: [
    PublicCallController,
    DashboardCallController,
    DashboardCallLogsController,
    DashboardCallFilterOptionHydrationController, CarrierWebhookController, TelnyxCarrierEventsController,
    PlivoCarrierEventsController, VobizCarrierEventsController, CloudonixCarrierEventsController,
    VonageCarrierEventsController],
  providers: [
    CallService,
    InboundAdmissionService,
    InboundIngressService,
    InboundFallbackService,
    CarrierWebhookService,
    {
      /**
       * The inbound media transport, `disabled` unless an operator installed one.
       *
       * The default is the refusing transport, and that default is the safety property: a
       * deployment that has not been configured for telephony answers no calls rather than
       * connecting callers to silence. Turning it on is a deliberate act, and even then the
       * transport itself refuses per registration until a SIP binding is locally ready.
       */
      provide: INBOUND_TELEPHONY_TRANSPORT,
      inject: [LiveKitSipInboundTransport],
      useFactory: (sip: LiveKitSipInboundTransport): InboundTelephonyTransport =>
        selectInboundTelephonyTransport(env().INBOUND_TELEPHONY_TRANSPORT, sip),
    },
    InboundCallbackService,
    CarrierEventLedgerService,
    CarrierWebhookNonceService,
    CarrierCallFactsService,
    InboundRuntimeBridgeService,
    TrunkFirstAdmissionService,
    CallSquadUniverseService,
    CallQueryService,
    CallDispatcherService,
    CallFilterOptionHydrationService,
    {
      provide: CALL_TRANSPORT_PROVIDER,
      inject: [RuntimeProvisioningService, OutboundDialService, RuntimeMediaReleaseService],
      useFactory: (runtime: RuntimeProvisioningService, dials: OutboundDialService, media: RuntimeMediaReleaseService) =>
        env().RUNTIME_REALTIME_PROVIDER === "livekit"
          ? new LiveKitWebCallTransportProvider(runtime, dials, media)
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
