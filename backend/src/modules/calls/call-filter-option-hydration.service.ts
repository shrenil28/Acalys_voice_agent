import { Inject, Injectable } from "@nestjs/common";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { assistants, calls, phoneNumbers, squads } from "../../common/db/schema.js";
import type { DashboardCallSelectedFilterOptionsQuery } from "./call-filter-option-hydration.schemas.js";
import type { CallFilterOption } from "./call.types.js";

@Injectable()
export class CallFilterOptionHydrationService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async hydrate(orgId: string, query: DashboardCallSelectedFilterOptionsQuery): Promise<CallFilterOption[]> {
    switch (query.kind) {
      case "assistant":
        return this.assistants(orgId, query.ids);
      case "squad":
        return this.squads(orgId, query.ids);
      case "phoneNumber":
        return this.phoneNumbers(orgId, query.ids);
      case "endedReason":
        return this.endedReasons(orgId, query.ids);
    }
  }

  private async assistants(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({
      id: assistants.id,
      name: assistants.name,
      deletedAt: assistants.deletedAt,
    }).from(assistants).where(and(eq(assistants.orgId, orgId), inArray(assistants.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, {
      id: row.id,
      label: row.name || row.id,
      deleted: row.deletedAt !== null,
    } satisfies CallFilterOption]));
    return ids.flatMap((id) => {
      const option = byId.get(id);
      return option ? [option] : [];
    });
  }

  private async squads(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({
      id: squads.id,
      name: squads.name,
      deletedAt: squads.deletedAt,
    }).from(squads).where(and(eq(squads.orgId, orgId), inArray(squads.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, {
      id: row.id,
      label: row.name || row.id,
      deleted: row.deletedAt !== null,
    } satisfies CallFilterOption]));
    return ids.flatMap((id) => {
      const option = byId.get(id);
      return option ? [option] : [];
    });
  }

  private async phoneNumbers(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({
      id: phoneNumbers.id,
      number: phoneNumbers.number,
      sipUri: phoneNumbers.sipUri,
      name: phoneNumbers.name,
      deletedAt: phoneNumbers.deletedAt,
    }).from(phoneNumbers).where(and(eq(phoneNumbers.orgId, orgId), inArray(phoneNumbers.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, {
      id: row.id,
      label: row.number ?? row.sipUri ?? row.name ?? row.id,
      deleted: row.deletedAt !== null,
    } satisfies CallFilterOption]));
    return ids.flatMap((id) => {
      const option = byId.get(id);
      return option ? [option] : [];
    });
  }

  private async endedReasons(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({ reason: calls.endedReason })
      .from(calls)
      .where(and(
        eq(calls.orgId, orgId),
        isNotNull(calls.endedReason),
        inArray(calls.endedReason, ids),
      ))
      .groupBy(calls.endedReason);
    const available = new Set(rows.flatMap((row) => row.reason === null ? [] : [row.reason]));
    return ids.filter((id) => available.has(id)).map((id) => ({ id, label: id }));
  }
}
