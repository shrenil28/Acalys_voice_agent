import { Controller, Get, Inject } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { RedisService } from "../../common/redis/redis.service.js";
import { env } from "../../config/env.js";
import { runtimeCapabilityReport } from "../runtime/recording/recording-capability.js";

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

  /**
   * What this deployment can actually do, as distinct from what it has code for.
   *
   * Unauthenticated alongside the other probes, and deliberately so: it reports only
   * capability names and blocker codes, never configuration values, endpoints or secrets. It
   * exists so "recording is implemented" can never be mistaken for "recording works here" --
   * an operator can read the answer instead of inferring it from a changelog.
   */
  @Get("capabilities")
  capabilities() {
    return runtimeCapabilityReport(env());
  }
}
