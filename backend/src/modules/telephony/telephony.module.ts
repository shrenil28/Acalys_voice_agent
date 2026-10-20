import { Module } from "@nestjs/common";
import { SecurityModule } from "../../common/security/security.module.js";
import { DurableJobModule } from "../durable-jobs/durable-job.module.js";
import { LiveKitProjectResolver } from "../runtime/livekit-project-resolver.service.js";
import { InboundCallbackService } from "../calls/inbound/inbound-callback.service.js";
import { CarrierEventLedgerService } from "../calls/inbound/carrier-event-ledger.service.js";
import { CarrierWebhookNonceService } from "../calls/inbound/carrier-webhook-nonce.service.js";
import { CarrierCallFactsService } from "./carrier-call-facts.service.js";
import { CarrierReconciliationService } from "./carrier-reconciliation.service.js";
import { InboundRuntimeBridgeService } from "../calls/inbound/inbound-runtime-bridge.service.js";
import { CarrierNumberProvisioningService } from "./carrier-number-provisioning.service.js";
import { LiveKitSipAdminFactory } from "./livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "./livekit-sip-binding.service.js";
import { LiveKitSipInboundTransport } from "./livekit-sip-inbound.transport.js";
import { TelephonyMaintenanceConsumer } from "./telephony-maintenance.consumer.js";
import { TelephonyProvisioningService } from "./telephony-provisioning.service.js";
import { CallLifecycleModule } from "../calls/call-lifecycle.module.js";
import { TelephonyDeprovisioningService } from "./telephony-deprovisioning.service.js";
import { PhoneNumberLifecycleRelayService } from "./phone-number-lifecycle-relay.service.js";
import { SmsDeliveryModule } from "../messaging/sms-delivery.module.js";
import { SmsProvidersModule } from "../messaging/sms-providers.module.js";
import { OutboundTrunkBindingService } from "./outbound/outbound-trunk-binding.service.js";
import { CarrierApplicationService } from "./carrier-application/carrier-application.service.js";
import { TelnyxCallControlService } from "./telnyx-call-control.service.js";
import { LiveKitSipIpTrunkService } from "./livekit-sip-ip-trunk.service.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { UsMessagingModule } from "../messaging/compliance/us/us-messaging.module.js";
import { MessagingRoutingModule } from "../messaging/messaging-routing.module.js";

/**
 * The telephony control plane.
 *
 * Deliberately separate from `CallModule`. That module owns a call in flight -- admission,
 * the carrier webhook, the answering decision. This one owns the long-lived configuration a
 * call depends on and never touches during one: trunks, dispatch rules, SIP credentials and
 * the carrier's own webhook record.
 *
 * It is imported by the API as well as by the worker, and the invariant that matters is NOT
 * "the API cannot reach these classes" -- it already reaches `LiveKitRoomAdapterFactory`
 * through `RuntimeModule`. It is that provisioning is only ever ENTERED from a durable job or
 * a reconciliation sweep, both of which run on the worker. The carrier webhook controller
 * holds no reference to anything here, and `TelephonyMaintenanceConsumer.start` is called
 * from exactly one place: `src/bin/telephony-worker.ts`.
 *
 * `InboundCallbackService` and `InboundRuntimeBridgeService` are declared here as well as in
 * `CallModule`: the maintenance worker needs their two expiry sweeps -- one for calls the
 * carrier never came back about, one for calls that were answered and never bridged -- and must
 * not import the call module's controllers to get them. Both hold no state, so two instances in
 * two containers is two objects over one database.
 */
@Module({
  // UsMessagingModule: the US registration reconciliation sweep runs on this worker's tick (SMS phase 3A);
  // MessagingRoutingModule: so does the messaging binding and sender-route sweep (SMS phase 3B).
  imports: [SecurityModule, DurableJobModule, CallLifecycleModule, SmsProvidersModule, UsMessagingModule, MessagingRoutingModule, SmsDeliveryModule],
  providers: [
    /**
     * Provided here rather than imported from `RuntimeModule`.
     *
     * Importing that module would drag the whole runtime container -- and through it
     * `AuthModule`, which needs Redis and the session machinery -- into a worker process that
     * serves no requests and has no session to guard. The files worker learned the same lesson
     * and records it in its own module.
     *
     * The resolver holds no state: it reads a credential and decrypts it. Two instances over
     * one database are two objects, not two answers.
     */
    LiveKitProjectResolver,
    // Same reasoning: a stateless reader over the database and keyring, provided here so the
    // worker does not import the account module's session-guarded controller.
    TelephonyCarrierCredentialResolver,
    LiveKitSipAdminFactory,
    LiveKitSipBindingService,
    LiveKitSipInboundTransport,
    CarrierNumberProvisioningService,
    TelephonyProvisioningService,
    TelephonyDeprovisioningService,
    OutboundTrunkBindingService,
    CarrierApplicationService,
    TelnyxCallControlService,
    LiveKitSipIpTrunkService,
    TelephonyMaintenanceConsumer,
    PhoneNumberLifecycleRelayService,
    InboundCallbackService,
    CarrierEventLedgerService,
    CarrierWebhookNonceService,
    CarrierCallFactsService,
    CarrierReconciliationService,
    InboundRuntimeBridgeService,
  ],
  exports: [
    TelephonyCarrierCredentialResolver,
    LiveKitSipBindingService,
    LiveKitSipInboundTransport,
    CarrierNumberProvisioningService,
    TelephonyProvisioningService,
    TelephonyDeprovisioningService,
    OutboundTrunkBindingService,
    CarrierApplicationService,
    TelnyxCallControlService,
    LiveKitSipIpTrunkService,
    TelephonyMaintenanceConsumer,
  ],
})
export class TelephonyModule {}
