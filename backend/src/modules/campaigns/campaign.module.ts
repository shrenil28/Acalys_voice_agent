import { Module } from "@nestjs/common";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { CallModule } from "../calls/call.module.js";
import { DashboardCampaignController, PublicCampaignController } from "./campaign.controller.js";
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
  imports: [CallModule, AuthModule, ApiKeyModule],
  controllers: [PublicCampaignController, DashboardCampaignController],
  providers: [CampaignService],
  exports: [CampaignService],
})
export class CampaignModule {}
