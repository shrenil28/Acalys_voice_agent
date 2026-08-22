import { Controller, Get } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { RedisService } from "../../common/redis/redis.service.js";

@Controller()
export class HealthController {
  constructor(
    private readonly database: Database,
    private readonly redis: RedisService,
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
