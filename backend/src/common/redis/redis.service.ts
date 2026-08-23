import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { Redis } from "ioredis";
import { env } from "../../config/env.js";

@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client: Redis;

  constructor() {
    this.client = new Redis(env().REDIS_URL, {
      connectTimeout: 500,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
    });
  }

  async healthcheck(): Promise<void> {
    const response = await this.client.ping();
    if (response !== "PONG") throw new Error("Redis did not answer PONG");
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.client.status !== "end") await this.client.quit();
  }
}
