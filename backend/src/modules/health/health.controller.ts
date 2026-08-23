import { Controller, Get, Inject } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { RedisService } from "../../common/redis/redis.service.js";

@Controller()
export class HealthController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  @Get("livez")
  liveness() {
    return { status: "ok" };
  }

  @Get("readyz")
  async readiness() {
    await Promise.all([this.database.healthcheck(), this.redis.healthcheck()]);
    return { status: "ok", checks: { postgres: "ok", redis: "ok" } };
  }
}
