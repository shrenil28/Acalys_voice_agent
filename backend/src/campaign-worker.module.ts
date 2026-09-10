import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { CampaignModule } from "./modules/campaigns/campaign.module.js";

/**
 * The Campaign worker's container.
 *
 * Not `AppModule`, for the same reason the telephony and files workers are not: this process
 * serves no requests, so it carries no controllers, no guards and no session machinery. It
 * holds decrypted campaign server headers and the organization signing secret while it makes
 * outbound requests, and every module it does not import is one fewer way for those to reach
 * something that talks to the internet.
 */
@Module({
  imports: [DatabaseModule, CampaignModule],
})
export class CampaignWorkerModule {}
