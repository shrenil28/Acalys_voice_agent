import { calls, squads } from "../../common/db/schema.js";

/**
 * Phase 1B.1 owns saved Squad identity in the canonical database schema. Re-exporting the
 * canonical objects keeps existing module boundaries intact without defining a second physical
 * Drizzle model for either table.
 */
export { squads };

/**
 * Compatibility alias for Phase 1B.1 callers while they are migrated to the canonical Call
 * model. This is the exact same Drizzle table object as `calls`, not a second `pgTable("calls")`.
 */
export const callSquadTargets = calls;

export type SquadRow = typeof squads.$inferSelect;
