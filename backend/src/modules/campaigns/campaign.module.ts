import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { CallModule } from "../calls/call.module.js";
import { WebhookModule } from "../webhooks/webhook.module.js";
import { CredentialModule } from "../credentials/credential.module.js";
import { CampaignCapacityService } from "./campaign-capacity.service.js";
import { CampaignDispatchService } from "./campaign-dispatch.service.js";
import { CampaignLifecycleService } from "./campaign-lifecycle.service.js";
import { HttpPredialClient, PREDIAL_CLIENT } from "./campaign-predial.client.js";
import { CampaignPredialService } from "./campaign-predial.service.js";
import { CampaignServerMessagePublisher } from "./campaign-server-message.publisher.js";
import { CampaignWorkerConsumer } from "./campaign-worker.consumer.js";
import { DashboardCampaignController, LegacyCampaignController, PublicCampaignController } from "./campaign.controller.js";
import { CampaignService } from "./campaign.service.js";

/**
 * The Campaign orchestration domain.
 *
 * Imports `CallModule` rather than reimplementing any part of it. That import IS the
 * architectural boundary: a Campaign reaches call execution only by calling the same Call
 * admission the public Call API calls, so a Call placed by a campaign is an ordinary Call
 * and the Call domain cannot tell that a campaign asked for it.
 *
 * Nothing points the other way. `CallModule` does not import this one and has no idea
 * campaigns exist, which is what keeps the dependency acyclic and the Call domain honest.
 */
@Module({
  imports: [CallModule, AuthModule, ApiKeyModule, WebhookModule, CredentialModule],
  controllers: [PublicCampaignController, LegacyCampaignController, DashboardCampaignController],
  providers: [
    CampaignService,
    CampaignCapacityService,
    CampaignLifecycleService,
    CampaignPredialService,
    CampaignDispatchService,
    CampaignServerMessagePublisher,
    CampaignWorkerConsumer,
    { provide: PREDIAL_CLIENT, useClass: HttpPredialClient },
  ],
  exports: [
    CampaignService,
    CampaignCapacityService,
    CampaignLifecycleService,
    CampaignDispatchService,
    CampaignPredialService,
    CampaignServerMessagePublisher,
    CampaignWorkerConsumer,
  ],
})
export class CampaignModule {}
