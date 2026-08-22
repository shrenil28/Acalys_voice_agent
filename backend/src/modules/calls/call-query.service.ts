import { Injectable, Inject } from "@nestjs/common";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Database } from "../../common/db/database.js";
import { assistants, calls, phoneNumbers } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { requestHash } from "../idempotency/idempotency.js";
import { callSquadTargets, squads } from "../squads/squad.schema.js";
import { serializeCall, serializeDashboardCall } from "./call.presenter.js";
import type {
  DashboardCallFilterOptionsQuery,
  DashboardCallListQuery,
  PublicCallListQuery,
} from "./call.schemas.js";
import type { CallEntity, CallFilterOption, DashboardCallEntity } from "./call.types.js";

type DashboardCursor = {
  v: 1;
  fingerprint: string;
  sortBy: DashboardCallListQuery["sortBy"];
  sortDir: DashboardCallListQuery["sortDir"];
  value: string | number | null;
  id: string;
};

type OptionCursor = { v: 1; fingerprint: string; label: string; id: string };

const callTarget = alias(callSquadTargets, "call_target");

/**
 * Encodes an object as a URL-safe Base64 string.
 *
 * @param value - The object to encode
 * @returns The URL-safe Base64 representation of `value`
 */
function encodeOpaque(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeOpaque<T>(value: string | undefined, code: string): T | undefined {
  if (!value) return undefined;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    if (Buffer.byteLength(decoded, "utf8") > 16 * 1024) throw new Error("cursor too large");
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid cursor");
    return parsed as T;
  } catch {
    throw new ApiError(400, code, "The pagination cursor is invalid.");
  }
}

/**
 * Restricts call queries to assistants authorized for an API-key principal.
 *
 * @param principal - The principal whose assistant permissions determine the restriction
 * @returns A SQL condition for the authorized assistants, or `undefined` when no restriction applies
 */
function allowedAssistantCondition(principal?: Principal): SQL<unknown> | undefined {
  if (principal?.authType !== "apiKey" || !principal.allowedAssistants?.length) return undefined;
  // Squad Calls deliberately participate using their authoritative materialized entry Assistant.
  return inArray(calls.assistantId, [...principal.allowedAssistants]);
}

/**
 * Builds SQL conditions for the specified date range boundaries.
 *
 * @param column - The database column to compare against the date values
 * @param values - Optional greater-than, greater-than-or-equal, less-than, and less-than-or-equal date boundaries
 * @returns SQL conditions representing the provided date range boundaries
 */
function dateRangeConditions(column: any, values: {
  gt?: string; ge?: string; lt?: string; le?: string;
}): SQL<unknown>[] {
  const conditions: SQL<unknown>[] = [];
  if (values.gt) conditions.push(gt(column, new Date(values.gt)));
  if (values.ge) conditions.push(gte(column, new Date(values.ge)));
  if (values.lt) conditions.push(lt(column, new Date(values.lt)));
  if (values.le) conditions.push(lte(column, new Date(values.le)));
  return conditions;
}

/**
 * Removes duplicate IDs and returns the remaining IDs in sorted order.
 *
 * @param values - The IDs to normalize
 * @returns A sorted array containing each unique ID
 */
function normalizedIds(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort();
}

/**
 * Creates a stable fingerprint for dashboard call filters and sorting parameters.
 *
 * @param query - The dashboard call filters and sort configuration to fingerprint
 * @returns A hash representing the normalized query parameters
 */
export function normalizeDashboardFingerprint(query: DashboardCallListQuery): string {
  return requestHash({
    id: query.id ?? null,
    assistantIds: [...(query.assistantIds ?? [])].sort(),
    squadIds: normalizedIds(query.squadIds),
    phoneNumberIds: [...(query.phoneNumberIds ?? [])].sort(),
    statuses: [...(query.statuses ?? [])].sort(),
    types: [...(query.types ?? [])].sort(),
    customerPhone: query.customerPhone ?? null,
    endedReasons: [...(query.endedReasons ?? [])].sort(),
    createdAtGt: query.createdAtGt ?? null,
    createdAtGe: query.createdAtGe ?? null,
    createdAtLt: query.createdAtLt ?? null,
    createdAtLe: query.createdAtLe ?? null,
    startedAtGt: query.startedAtGt ?? null,
    startedAtGe: query.startedAtGe ?? null,
    startedAtLt: query.startedAtLt ?? null,
    startedAtLe: query.startedAtLe ?? null,
    durationMin: query.durationMin ?? null,
    durationMax: query.durationMax ?? null,
    costMin: query.costMin ?? null,
    costMax: query.costMax ?? null,
    sortBy: query.sortBy,
    sortDir: query.sortDir,
  });
}

function dashboardCursorCondition(query: DashboardCallListQuery, cursor: DashboardCursor | undefined): SQL<unknown> | undefined {
  if (!cursor) return undefined;
  const expected = normalizeDashboardFingerprint(query);
  if (
    cursor.v !== 1
    || cursor.fingerprint !== expected
    || cursor.sortBy !== query.sortBy
    || cursor.sortDir !== query.sortDir
    || typeof cursor.id !== "string"
  ) throw new ApiError(400, "CURSOR_QUERY_MISMATCH", "The pagination cursor does not belong to this filter/sort query.");

  const idCmp = query.sortDir === "asc" ? gt(calls.id, cursor.id) : lt(calls.id, cursor.id);
  const valueCmp = (column: any, value: any) => query.sortDir === "asc" ? gt(column, value) : lt(column, value);

  switch (query.sortBy) {
    case "createdAt": {
      if (typeof cursor.value !== "string" || Number.isNaN(Date.parse(cursor.value))) throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
      const value = new Date(cursor.value);
      return or(valueCmp(calls.createdAt, value), and(eq(calls.createdAt, value), idCmp));
    }
    case "cost": {
      if (typeof cursor.value !== "number" || !Number.isFinite(cursor.value)) throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
      return or(valueCmp(calls.costMicros, cursor.value), and(eq(calls.costMicros, cursor.value), idCmp));
    }
    case "startedAt": {
      if (cursor.value === null) return and(isNull(calls.startedAt), idCmp);
      if (typeof cursor.value !== "string" || Number.isNaN(Date.parse(cursor.value))) throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
      const value = new Date(cursor.value);
      return or(valueCmp(calls.startedAt, value), and(eq(calls.startedAt, value), idCmp), isNull(calls.startedAt));
    }
    case "duration": {
      if (cursor.value === null) return and(isNull(calls.durationMs), idCmp);
      if (typeof cursor.value !== "number" || !Number.isFinite(cursor.value)) throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
      return or(valueCmp(calls.durationMs, cursor.value), and(eq(calls.durationMs, cursor.value), idCmp), isNull(calls.durationMs));
    }
  }
}

function dashboardOrder(query: DashboardCallListQuery): SQL<unknown>[] {
  const idOrder = query.sortDir === "asc" ? asc(calls.id) : desc(calls.id);
  if (query.sortBy === "createdAt") return [query.sortDir === "asc" ? asc(calls.createdAt) : desc(calls.createdAt), idOrder];
  if (query.sortBy === "cost") return [query.sortDir === "asc" ? asc(calls.costMicros) : desc(calls.costMicros), idOrder];
  if (query.sortBy === "startedAt") return [sql`${calls.startedAt} ${sql.raw(query.sortDir === "asc" ? "ASC" : "DESC")} NULLS LAST`, idOrder];
  return [sql`${calls.durationMs} ${sql.raw(query.sortDir === "asc" ? "ASC" : "DESC")} NULLS LAST`, idOrder];
}

/**
 * Extracts the value used to sort a call for dashboard pagination.
 *
 * @param row - The call record whose sort value is extracted
 * @param sortBy - The dashboard sort field
 * @returns The sort value, or `null` when the selected field has no value
 */
function cursorValue(row: typeof calls.$inferSelect, sortBy: DashboardCallListQuery["sortBy"]): string | number | null {
  switch (sortBy) {
    case "createdAt": return row.createdAt.toISOString();
    case "startedAt": return row.startedAt?.toISOString() ?? null;
    case "duration": return row.durationMs;
    case "cost": return row.costMicros;
  }
}

/**
 * Builds the organization-scoped join condition between call targets and calls.
 *
 * @returns A condition matching target and call IDs within the same organization.
 */
function targetJoin() {
  return and(eq(callTarget.id, calls.id), eq(callTarget.orgId, calls.orgId));
}

@Injectable()
export class CallQueryService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async listPublic(orgId: string, query: PublicCallListQuery, principal?: Principal): Promise<CallEntity[]> {
    if (query.limit === 0) return [];
    const conditions: SQL<unknown>[] = [eq(calls.orgId, orgId)];
    if (query.id) conditions.push(eq(calls.id, query.id));
    if (query.assistantId) conditions.push(and(eq(callTarget.targetKind, "assistant"), eq(calls.assistantId, query.assistantId))!);
    if (query.phoneNumberId) conditions.push(eq(calls.phoneNumberId, query.phoneNumberId));
    conditions.push(...dateRangeConditions(calls.createdAt, { gt: query.createdAtGt, ge: query.createdAtGe, lt: query.createdAtLt, le: query.createdAtLe }));
    conditions.push(...dateRangeConditions(calls.updatedAt, { gt: query.updatedAtGt, ge: query.updatedAtGe, lt: query.updatedAtLt, le: query.updatedAtLe }));
    const allowlist = allowedAssistantCondition(principal);
    if (allowlist) conditions.push(allowlist);

    const rows = await this.database.db.select({ call: calls, squadId: callTarget.squadId }).from(calls)
      .innerJoin(callTarget, targetJoin())
      .where(and(...conditions)).orderBy(desc(calls.createdAt), desc(calls.id)).limit(query.limit);
    return rows.map((row) => serializeCall(row.call, undefined, { squadId: row.squadId }));
  }

  async getDashboard(orgId: string, id: string): Promise<DashboardCallEntity> {
    const [row] = await this.database.db.select({
      call: calls,
      squadId: callTarget.squadId,
      assistantName: assistants.name,
      assistantDeletedAt: assistants.deletedAt,
      squadName: squads.name,
      squadDeletedAt: squads.deletedAt,
      phoneNumber: phoneNumbers.number,
      phoneNumberName: phoneNumbers.name,
      phoneNumberDeletedAt: phoneNumbers.deletedAt,
    }).from(calls)
      .innerJoin(callTarget, targetJoin())
      .innerJoin(assistants, and(eq(assistants.id, calls.assistantId), eq(assistants.orgId, calls.orgId)))
      .leftJoin(squads, and(eq(squads.id, callTarget.squadId), eq(squads.orgId, calls.orgId)))
      .leftJoin(phoneNumbers, and(eq(phoneNumbers.id, calls.phoneNumberId), eq(phoneNumbers.orgId, calls.orgId)))
      .where(and(eq(calls.orgId, orgId), eq(calls.id, id))).limit(1);
    if (!row) throw Errors.notFound("call");
    return serializeDashboardCall(row.call, {
      assistantName: row.assistantName,
      assistantDeletedAt: row.assistantDeletedAt,
      squadId: row.squadId,
      squadName: row.squadName,
      squadDeletedAt: row.squadDeletedAt,
      phoneNumber: row.phoneNumber,
      phoneNumberName: row.phoneNumberName,
      phoneNumberDeletedAt: row.phoneNumberDeletedAt,
    });
  }

  async listDashboard(orgId: string, query: DashboardCallListQuery): Promise<{
    items: DashboardCallEntity[];
    nextCursor?: string;
    totalCount: number;
  }> {
    const base: SQL<unknown>[] = [eq(calls.orgId, orgId)];
    if (query.id) base.push(eq(calls.id, query.id));
    if (query.assistantIds?.length) base.push(and(eq(callTarget.targetKind, "assistant"), inArray(calls.assistantId, query.assistantIds))!);
    if (query.squadIds?.length) base.push(and(eq(callTarget.targetKind, "squad"), inArray(callTarget.squadId, normalizedIds(query.squadIds)))!);
    if (query.phoneNumberIds?.length) base.push(inArray(calls.phoneNumberId, query.phoneNumberIds));
    if (query.statuses?.length) base.push(inArray(calls.status, query.statuses));
    if (query.types?.length) base.push(inArray(calls.type, query.types));
    if (query.customerPhone) base.push(eq(calls.customerPhone, query.customerPhone));
    if (query.endedReasons?.length) base.push(inArray(calls.endedReason, query.endedReasons));
    base.push(...dateRangeConditions(calls.createdAt, { gt: query.createdAtGt, ge: query.createdAtGe, lt: query.createdAtLt, le: query.createdAtLe }));
    base.push(...dateRangeConditions(calls.startedAt, { gt: query.startedAtGt, ge: query.startedAtGe, lt: query.startedAtLt, le: query.startedAtLe }));
    if (query.durationMin !== undefined) base.push(gte(calls.durationMs, Math.round(query.durationMin * 1000)));
    if (query.durationMax !== undefined) base.push(lte(calls.durationMs, Math.round(query.durationMax * 1000)));
    if (query.costMin !== undefined) base.push(gte(calls.costMicros, Math.round(query.costMin * 1_000_000)));
    if (query.costMax !== undefined) base.push(lte(calls.costMicros, Math.round(query.costMax * 1_000_000)));

    const cursor = decodeOpaque<DashboardCursor>(query.cursor, "INVALID_CURSOR");
    const cursorCondition = dashboardCursorCondition(query, cursor);
    const pageConditions = cursorCondition ? [...base, cursorCondition] : base;

    const [rows, counts] = await Promise.all([
      this.database.db.select({
        call: calls,
        squadId: callTarget.squadId,
        assistantName: assistants.name,
        assistantDeletedAt: assistants.deletedAt,
        squadName: squads.name,
        squadDeletedAt: squads.deletedAt,
        phoneNumber: phoneNumbers.number,
        phoneNumberName: phoneNumbers.name,
        phoneNumberDeletedAt: phoneNumbers.deletedAt,
      }).from(calls)
        .innerJoin(callTarget, targetJoin())
        .innerJoin(assistants, and(eq(assistants.id, calls.assistantId), eq(assistants.orgId, calls.orgId)))
        .leftJoin(squads, and(eq(squads.id, callTarget.squadId), eq(squads.orgId, calls.orgId)))
        .leftJoin(phoneNumbers, and(eq(phoneNumbers.id, calls.phoneNumberId), eq(phoneNumbers.orgId, calls.orgId)))
        .where(and(...pageConditions))
        .orderBy(...dashboardOrder(query))
        .limit(query.limit + 1),
      this.database.db.select({ totalCount: sql<number>`count(*)::int` }).from(calls)
        .innerJoin(callTarget, targetJoin()).where(and(...base)),
    ]);

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);
    const fingerprint = normalizeDashboardFingerprint(query);
    return {
      items: page.map((row) => serializeDashboardCall(row.call, {
        assistantName: row.assistantName,
        assistantDeletedAt: row.assistantDeletedAt,
        squadId: row.squadId,
        squadName: row.squadName,
        squadDeletedAt: row.squadDeletedAt,
        phoneNumber: row.phoneNumber,
        phoneNumberName: row.phoneNumberName,
        phoneNumberDeletedAt: row.phoneNumberDeletedAt,
      })),
      totalCount: counts[0]?.totalCount ?? 0,
      ...(hasMore && last ? {
        nextCursor: encodeOpaque({
          v: 1,
          fingerprint,
          sortBy: query.sortBy,
          sortDir: query.sortDir,
          value: cursorValue(last.call, query.sortBy),
          id: last.call.id,
        } satisfies DashboardCursor),
      } : {}),
    };
  }

  async filterOptions(orgId: string, query: DashboardCallFilterOptionsQuery): Promise<{
    items: CallFilterOption[];
    nextCursor?: string;
  }> {
    const fingerprint = requestHash({ kind: query.kind, q: query.q.toLocaleLowerCase("en-US") });
    const cursor = decodeOpaque<OptionCursor>(query.cursor, "INVALID_CURSOR");
    if (cursor && (cursor.v !== 1 || cursor.fingerprint !== fingerprint || typeof cursor.label !== "string" || typeof cursor.id !== "string")) {
      throw new ApiError(400, "CURSOR_QUERY_MISMATCH", "The filter-option cursor does not belong to this search.");
    }

    if (query.kind === "endedReason") return this.endedReasonOptions(orgId, query, fingerprint, cursor);
    if (query.kind === "assistant") return this.assistantOptions(orgId, query, fingerprint, cursor);
    if (query.kind === "squad") return this.squadOptions(orgId, query, fingerprint, cursor);
    return this.phoneNumberOptions(orgId, query, fingerprint, cursor);
  }

  private async assistantOptions(orgId: string, query: DashboardCallFilterOptionsQuery, fingerprint: string, cursor?: OptionCursor) {
    const label = sql<string>`coalesce(nullif(${assistants.name}, ''), ${calls.assistantId})`;
    const lowerLabel = sql<string>`lower(${label})`;
    const conditions: SQL<unknown>[] = [eq(calls.orgId, orgId), eq(callTarget.targetKind, "assistant")];
    if (query.q) conditions.push(or(ilike(assistants.name, `%${query.q}%`), ilike(calls.assistantId, `%${query.q}%`))!);
    if (cursor) conditions.push(or(gt(lowerLabel, cursor.label.toLowerCase()), and(eq(lowerLabel, cursor.label.toLowerCase()), or(gt(label, cursor.label), and(eq(label, cursor.label), gt(calls.assistantId, cursor.id)))))!);

    const rows = await this.database.db.select({ id: calls.assistantId, label, deletedAt: assistants.deletedAt })
      .from(calls).innerJoin(callTarget, targetJoin())
      .innerJoin(assistants, and(eq(assistants.id, calls.assistantId), eq(assistants.orgId, calls.orgId)))
      .where(and(...conditions)).groupBy(calls.assistantId, assistants.name, assistants.deletedAt)
      .orderBy(lowerLabel, label, calls.assistantId).limit(query.limit + 1);
    return this.optionPage(rows.map((row) => ({ id: row.id, label: row.label, deleted: row.deletedAt !== null })), query.limit, fingerprint);
  }

  private async squadOptions(orgId: string, query: DashboardCallFilterOptionsQuery, fingerprint: string, cursor?: OptionCursor) {
    const label = sql<string>`coalesce(nullif(${squads.name}, ''), ${callTarget.squadId})`;
    const lowerLabel = sql<string>`lower(${label})`;
    const conditions: SQL<unknown>[] = [eq(calls.orgId, orgId), eq(callTarget.targetKind, "squad"), isNotNull(callTarget.squadId)];
    if (query.q) conditions.push(or(ilike(squads.name, `%${query.q}%`), ilike(callTarget.squadId, `%${query.q}%`))!);
    if (cursor) conditions.push(or(gt(lowerLabel, cursor.label.toLowerCase()), and(eq(lowerLabel, cursor.label.toLowerCase()), or(gt(label, cursor.label), and(eq(label, cursor.label), gt(callTarget.squadId, cursor.id)))))!);

    const rows = await this.database.db.select({ id: callTarget.squadId, label, deletedAt: squads.deletedAt })
      .from(calls).innerJoin(callTarget, targetJoin())
      .innerJoin(squads, and(eq(squads.id, callTarget.squadId), eq(squads.orgId, calls.orgId)))
      .where(and(...conditions)).groupBy(callTarget.squadId, squads.name, squads.deletedAt)
      .orderBy(lowerLabel, label, callTarget.squadId).limit(query.limit + 1);
    const options = rows.filter((row): row is typeof row & { id: string } => row.id !== null)
      .map((row) => ({ id: row.id, label: row.label, deleted: row.deletedAt !== null }));
    return this.optionPage(options, query.limit, fingerprint);
  }

  private async phoneNumberOptions(orgId: string, query: DashboardCallFilterOptionsQuery, fingerprint: string, cursor?: OptionCursor) {
    const label = sql<string>`coalesce(${phoneNumbers.number}, ${phoneNumbers.sipUri}, nullif(${phoneNumbers.name}, ''), ${calls.phoneNumberId})`;
    const lowerLabel = sql<string>`lower(${label})`;
    const conditions: SQL<unknown>[] = [eq(calls.orgId, orgId), isNotNull(calls.phoneNumberId)];
    if (query.q) conditions.push(sql`${label} ILIKE ${`%${query.q}%`}`);
    if (cursor) conditions.push(or(gt(lowerLabel, cursor.label.toLowerCase()), and(eq(lowerLabel, cursor.label.toLowerCase()), or(gt(label, cursor.label), and(eq(label, cursor.label), gt(calls.phoneNumberId, cursor.id)))))!);

    const rows = await this.database.db.select({ id: calls.phoneNumberId, label, deletedAt: phoneNumbers.deletedAt })
      .from(calls).innerJoin(phoneNumbers, and(eq(phoneNumbers.id, calls.phoneNumberId), eq(phoneNumbers.orgId, calls.orgId)))
      .where(and(...conditions)).groupBy(calls.phoneNumberId, phoneNumbers.number, phoneNumbers.sipUri, phoneNumbers.name, phoneNumbers.deletedAt)
      .orderBy(lowerLabel, label, calls.phoneNumberId).limit(query.limit + 1);
    const options = rows.filter((row): row is typeof row & { id: string } => row.id !== null)
      .map((row) => ({ id: row.id, label: row.label, deleted: row.deletedAt !== null }));
    return this.optionPage(options, query.limit, fingerprint);
  }

  private async endedReasonOptions(orgId: string, query: DashboardCallFilterOptionsQuery, fingerprint: string, cursor?: OptionCursor) {
    const reason = calls.endedReason;
    const lowerReason = sql<string>`lower(${reason})`;
    const conditions: SQL<unknown>[] = [eq(calls.orgId, orgId), isNotNull(reason)];
    if (query.q) conditions.push(ilike(reason, `%${query.q}%`));
    if (cursor) conditions.push(or(gt(lowerReason, cursor.label.toLowerCase()), and(eq(lowerReason, cursor.label.toLowerCase()), gt(reason, cursor.label)))!);

    const rows = await this.database.db.select({ reason }).from(calls).where(and(...conditions))
      .groupBy(reason).orderBy(lowerReason, reason).limit(query.limit + 1);
    const options = rows.filter((row): row is { reason: string } => row.reason !== null).map((row) => ({ id: row.reason, label: row.reason }));
    return this.optionPage(options, query.limit, fingerprint);
  }

  private optionPage(items: CallFilterOption[], limit: number, fingerprint: string): { items: CallFilterOption[]; nextCursor?: string } {
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page.at(-1);
    return {
      items: page,
      ...(hasMore && last ? { nextCursor: encodeOpaque({ v: 1, fingerprint, label: last.label, id: last.id } satisfies OptionCursor) } : {}),
    };
  }
}
