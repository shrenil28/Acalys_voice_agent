import { Module } from "@nestjs/common";
import { TelephonyCarrierCredentialResolver } from "../../../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { ComplianceProvidersModule } from "../../compliance-providers.module.js";
import { SmsProvidersModule } from "../../sms-providers.module.js";
import { MessagingComplianceModule } from "../messaging-compliance.module.js";
import { UsMessagingOnboardingService } from "./us-onboarding.service.js";
import { UsMessagingReconciliationService } from "./us-reconciliation.service.js";

/**
 * US messaging registration (SMS phase 3A): onboarding (discovery, drafts, explicit submissions)
 * and reconciliation. No HTTP: the API imports it for its controller, the telephony worker for the
 * reconciliation sweep. The credential resolver is stateless, so each container holds its own.
 */
@Module({
  imports: [MessagingComplianceModule, ComplianceProvidersModule, SmsProvidersModule],
  providers: [UsMessagingOnboardingService, UsMessagingReconciliationService, TelephonyCarrierCredentialResolver],
  exports: [UsMessagingOnboardingService, UsMessagingReconciliationService],
})
export class UsMessagingModule {}
