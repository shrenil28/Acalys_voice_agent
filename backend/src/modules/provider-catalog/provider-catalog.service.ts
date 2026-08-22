import { Injectable } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { providerCatalogEntries } from "../../common/db/schema.js";
import type { ProviderKind } from "./provider-catalog.schemas.js";

@Injectable()
export class ProviderCatalogService {
  constructor(private readonly database: Database) {}

  async list(kind?: ProviderKind) {
    const where = kind
      ? and(eq(providerCatalogEntries.enabled, true), eq(providerCatalogEntries.kind, kind))
      : eq(providerCatalogEntries.enabled, true);
    const rows = await this.database.db.select().from(providerCatalogEntries)
      .where(where)
      .orderBy(asc(providerCatalogEntries.kind), asc(providerCatalogEntries.sortOrder), asc(providerCatalogEntries.displayName));
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      key: row.providerKey,
      name: row.displayName,
      capabilities: row.capabilities,
    }));
  }
}
