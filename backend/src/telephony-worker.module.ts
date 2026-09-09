import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { TelephonyModule } from "./modules/telephony/telephony.module.js";

/**
 * The telephony worker's container.
 *
 * Not `AppModule`, for the same reason the files worker is not: this process serves no
 * requests, so it carries no controllers, no guards and no session machinery. It holds
 * provider credentials -- LiveKit API secrets and carrier auth tokens -- and every module it
 * does not import is one fewer way for those to reach something that talks to the internet.
 */
@Module({
  imports: [DatabaseModule, TelephonyModule],
})
export class TelephonyWorkerModule {}
