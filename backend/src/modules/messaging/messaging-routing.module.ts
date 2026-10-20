import { Module } from "@nestjs/common";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { MessagingProviderBindingService } from "./messaging-provider-binding.service.js";
import { SmsProvidersModule } from "./sms-providers.module.js";

/**
 * Inbound routing for providers that route through a binding (SMS phase 3B): the bindings Acalys
 * owns and every sender's assignment to one. No HTTP: the API imports it for ingress and the
 * reconcile endpoint, the telephony worker for the sweep. The credential resolver is stateless, so
 * each container holds its own.
 */
@Module({
  imports: [SmsProvidersModule],
  providers: [MessagingProviderBindingService, TelephonyCarrierCredentialResolver],
  exports: [MessagingProviderBindingService],
})
export class MessagingRoutingModule {}
