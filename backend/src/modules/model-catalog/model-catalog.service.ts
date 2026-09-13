import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { providerCatalogEntries } from "../../common/db/schema.js";
import { providerEntry, providerIsExecutable } from "../provider-catalog/provider-registry.js";
import { CATALOGUED_KINDS, modelCatalogFor, type CatalogValueSet, type CataloguedKind } from "./model-registry.js";

/** One served entry. Flat rather than a union, so a client reads the same fields for every provider. */
export type ModelCatalogResponseEntry = {
  provider: string;
  kind: CataloguedKind;
  source: "reference" | "none";
  reason: string | null;
  executable: boolean;
  selectable: boolean;
  models: CatalogValueSet | null;
  languages: CatalogValueSet | null;
  voices: CatalogValueSet | null;
};

@Injectable()
export class ModelCatalogService {
  constructor(private readonly database: Database) {}

  /**
   * The model catalogue for every provider an operator has not withdrawn.
   *
   * Rows come from `provider_catalog_entries`, in the same order the provider catalogue serves
   * them, so disabling a provider there removes its models here too without a deploy. The lists
   * come from the code-owned catalogue.
   */
  async list(filter: { kind?: CataloguedKind; provider?: string }) {
    const conditions = [
      eq(providerCatalogEntries.enabled, true),
      filter.kind ? eq(providerCatalogEntries.kind, filter.kind) : inArray(providerCatalogEntries.kind, [...CATALOGUED_KINDS]),
    ];
    if (filter.provider) conditions.push(eq(providerCatalogEntries.providerKey, filter.provider));

    const rows = await this.database.db
      .select({ kind: providerCatalogEntries.kind, providerKey: providerCatalogEntries.providerKey })
      .from(providerCatalogEntries)
      .where(and(...conditions))
      .orderBy(asc(providerCatalogEntries.kind), asc(providerCatalogEntries.sortOrder), asc(providerCatalogEntries.displayName));

    return rows.flatMap((row): ModelCatalogResponseEntry[] => {
      const kind = row.kind as CataloguedKind;
      // A row this build has no catalogue for (an operator-inserted provider) is omitted rather
      // than served with empty lists, which would claim the provider offers nothing.
      const catalog = modelCatalogFor(row.providerKey, kind);
      if (!catalog) return [];
      const common = {
        provider: catalog.providerKey,
        kind: catalog.kind,
        executable: providerIsExecutable(catalog.providerKey, kind),
        selectable: providerEntry(catalog.providerKey)?.assistantSelectableKinds.includes(kind) ?? false,
      };
      return catalog.source === "reference"
        ? [{ ...common, source: catalog.source, reason: null, models: catalog.models, languages: catalog.languages, voices: catalog.voices }]
        : [{ ...common, source: catalog.source, reason: catalog.reason, models: null, languages: null, voices: null }];
    });
  }
}
