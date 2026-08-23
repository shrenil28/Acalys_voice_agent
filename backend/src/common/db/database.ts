import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { env } from "../../config/env.js";
import * as schema from "./schema.js";

@Injectable()
export class Database implements OnApplicationShutdown {
  readonly client: Sql;
  readonly db: PostgresJsDatabase<typeof schema>;

  constructor() {
    this.client = postgres(env().DATABASE_URL, {
      max: 20,
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false,
      transform: { undefined: null },
    });
    this.db = drizzle(this.client, { schema });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  async healthcheck(): Promise<void> {
    await this.client`select 1`;
  }
}
