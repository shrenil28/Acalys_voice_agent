import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { Database } from "../../common/db/database.js";
import { SchemaCompatibilityService } from "../../common/db/schema-compatibility.service.js";
import { RedisService } from "../../common/redis/redis.service.js";
import { env } from "../../config/env.js";
import { runtimeCapabilityReport } from "../runtime/recording/recording-capability.js";

@Controller()
export class HealthController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(SchemaCompatibilityService) private readonly schema: SchemaCompatibilityService,
  ) {}

  /**
   * The process is running. Deliberately says nothing about whether it should receive traffic:
   * a process refusing work because its database is behind is alive and correctly not ready, and
   * failing liveness there would restart it in a loop that fixes nothing.
   */
  @Get("livez")
  liveness() {
    return { status: "ok" };
  }

  /**
   * Whether this process can serve correctly -- not whether its dependencies answered.
   *
   * Release Gate R1 found the difference the hard way: a process against a database one
   * migration behind returned 200 here, because PostgreSQL and Redis were both reachable, and
   * then failed the first write touching a new column. An orchestrator would have sent it
   * traffic.
   */
  @Get("readyz")
  async readiness(@Res({ passthrough: true }) reply: FastifyReply) {
    /**
     * A dependency outage is Service Unavailable, not an internal fault.
     *
     * Letting the healthcheck rejection propagate produced a 500, which contradicts this route's
     * own documented contract and misdirects an operator: 500 says "this build is broken" and
     * pages whoever shipped it, while 503 says "a dependency is down, hold traffic". The driver's
     * message is deliberately discarded rather than reported -- it is a natural place for a host,
     * port or credential to escape an unauthenticated probe.
     */
    const [postgres, redis] = await Promise.all([
      this.database.healthcheck().then(() => "ok" as const).catch(() => "unavailable" as const),
      this.redis.healthcheck().then(() => "ok" as const).catch(() => "unavailable" as const),
    ]);
    if (postgres !== "ok" || redis !== "ok") {
      reply.status(503);
      return { status: "unavailable", checks: { postgres, redis, schema: "unknown" } };
    }

    const schema = await this.schema.check();
    if (schema.state !== "compatible") {
      /**
       * Refused for `behind`, `ahead` and `unreadable` alike. `ahead` is not symmetry for its own
       * sake: during a rolling deploy an old process meeting an already-migrated database is
       * exactly where a write can hit a constraint the running code has never heard of.
       *
       * The status is set on the reply rather than thrown, because the application's error filter
       * flattens a thrown payload into a generic `HTTP_ERROR` -- and the diagnostic is the whole
       * point of this response. The body carries states, counts and migration filenames only.
       */
      reply.status(503);
      return {
        status: "unavailable",
        checks: { postgres: "ok", redis: "ok", schema: schema.state },
        schema,
      };
    }
    return { status: "ok", checks: { postgres: "ok", redis: "ok", schema: "compatible" } };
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
