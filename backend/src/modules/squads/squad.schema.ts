import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Minimal persisted Squad identity for Phase 1B.1.
 *
 * Full Squad orchestration/versioning/runtime intentionally remains out of scope. The entry
 * Assistant is the only execution-facing field needed to materialize a saved Squad target into
 * the accepted Assistant-based Call runtime while preserving authoritative historical squadId.
 */
export const squads = pgTable("squads", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  entryAssistantId: text("entry_assistant_id").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
});

/**
 * Projection of the Phase 1B.1 target columns on the existing calls table. Keeping this narrow
 * avoids duplicating the accepted Call schema definition while letting Call code read/write the
 * new columns added by migration 0015.
 */
export const callSquadTargets = pgTable("calls", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  assistantId: text("assistant_id").notNull(),
  targetKind: text("target_kind").$type<"assistant" | "squad">().notNull(),
  squadId: text("squad_id"),
});

export type SquadRow = typeof squads.$inferSelect;
