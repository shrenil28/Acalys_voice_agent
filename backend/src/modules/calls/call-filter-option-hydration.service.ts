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
      id: calls.assistantId,
      name: assistants.name,
      deletedAt: assistants.deletedAt,
    }).from(calls)
      .innerJoin(assistants, and(eq(assistants.id, calls.assistantId), eq(assistants.orgId, calls.orgId)))
      .where(and(
        eq(calls.orgId, orgId),
        eq(calls.targetKind, "assistant"),
        inArray(calls.assistantId, ids),
      ))
      .groupBy(calls.assistantId, assistants.name, assistants.deletedAt);
    const options = rows.map((row) => ({
      id: row.id,
      label: row.name || row.id,
      deleted: row.deletedAt !== null,
    } satisfies CallFilterOption));
    const byId = new Map(options.map((option) => [option.id, option]));
    return ids.flatMap((id) => {
      const option = byId.get(id);
      return option ? [option] : [];
    });
  }

  private async squads(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({
      id: calls.squadId,
      name: squads.name,
      deletedAt: squads.deletedAt,
    }).from(calls)
      .innerJoin(squads, and(eq(squads.id, calls.squadId), eq(squads.orgId, calls.orgId)))
      .where(and(
        eq(calls.orgId, orgId),
        eq(calls.targetKind, "squad"),
        isNotNull(calls.squadId),
        inArray(calls.squadId, ids),
      ))
      .groupBy(calls.squadId, squads.name, squads.deletedAt);
    const options = rows.filter((row): row is typeof row & { id: string } => row.id !== null)
      .map((row) => ({
        id: row.id,
        label: row.name || row.id,
        deleted: row.deletedAt !== null,
      } satisfies CallFilterOption));
    const byId = new Map(options.map((option) => [option.id, option]));
    return ids.flatMap((id) => {
      const option = byId.get(id);
      return option ? [option] : [];
    });
  }

  private async phoneNumbers(orgId: string, ids: string[]): Promise<CallFilterOption[]> {
    const rows = await this.database.db.select({
      id: calls.phoneNumberId,
      number: phoneNumbers.number,
      sipUri: phoneNumbers.sipUri,
      name: phoneNumbers.name,
      deletedAt: phoneNumbers.deletedAt,
    }).from(calls)
      .innerJoin(phoneNumbers, and(eq(phoneNumbers.id, calls.phoneNumberId), eq(phoneNumbers.orgId, calls.orgId)))
      .where(and(
        eq(calls.orgId, orgId),
        isNotNull(calls.phoneNumberId),
        inArray(calls.phoneNumberId, ids),
      ))
      .groupBy(calls.phoneNumberId, phoneNumbers.number, phoneNumbers.sipUri, phoneNumbers.name, phoneNumbers.deletedAt);
    const options = rows.filter((row): row is typeof row & { id: string } => row.id !== null)
      .map((row) => ({
        id: row.id,
        label: row.number ?? row.sipUri ?? row.name ?? row.id,
        deleted: row.deletedAt !== null,
      } satisfies CallFilterOption));
    const byId = new Map(options.map((option) => [option.id, option]));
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
