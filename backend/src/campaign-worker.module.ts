import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { RedisModule } from "./common/redis/redis.module.js";
import { CampaignModule } from "./modules/campaigns/campaign.module.js";

/**
 * The Campaign worker's container.
 *
 * Not `AppModule`: this process serves no requests, so it registers no HTTP server, no global
 * filters and no routes, and nothing here is reachable from the network.
 *
 * It is, however, less minimal than the telephony and files workers, and the reason is the
 * point of the whole slice. Campaigns create Calls through the SAME admission primitive the
 * public Call API uses, so this process imports `CampaignModule`, which imports `CallModule`,
 * which brings the Call domain's own dependencies -- including the auth machinery its
 * controllers are declared with, and the Redis those depend on.
 *
 * That transitive weight is the price of not having a second Call path, and it is worth
 * paying: a leaner worker would mean a campaign-shaped way to create a Call, which is exactly
 * the thing this design exists to prevent. `RedisModule` is therefore imported deliberately
 * rather than discovered at boot.
 */
@Module({
  imports: [DatabaseModule, RedisModule, CampaignModule],
})
export class CampaignWorkerModule {}
