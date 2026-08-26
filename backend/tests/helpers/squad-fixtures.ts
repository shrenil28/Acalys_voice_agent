import type { Database } from "../../src/common/db/database.js";
import { squadMembers, squads } from "../../src/common/db/schema.js";

type SeedSquad = {
  id: string;
  orgId: string;
  name: string;
  entryAssistantId: string;
};

/**
 * Persists saved Squads directly, the way a test fixture predating the API would.
 *
 * A Squad's entry Assistant is required to be one of its members -- otherwise starting a Call
 * on that Squad would route to an Assistant outside it. `squads_entry_is_member_trigger`
 * enforces that in the database, and because it is DEFERRABLE INITIALLY DEFERRED the check
 * lands at COMMIT: the Squad and its entry member must be written in the same transaction.
 * SquadService already does this in production, and this helper is the fixture equivalent, so
 * specs seeding Squads by hand do not each have to rediscover the ordering.
 */
export async function seedSquads(db: Database, rows: SeedSquad[], now = new Date()): Promise<void> {
  await db.db.transaction(async (tx) => {
    await tx.insert(squads).values(
      rows.map((row) => ({ ...row, createdAt: now, updatedAt: now })),
    );
    await tx.insert(squadMembers).values(
      rows.map((row) => ({
        id: `sqm_${row.id}`,
        orgId: row.orgId,
        squadId: row.id,
        assistantId: row.entryAssistantId,
        // Unique per Squad, which is all the constraint requires; handoff addressing is
        // exercised by the Squads suite rather than these Call-side specs.
        memberName: "entry",
        position: 0,
        createdAt: now,
        updatedAt: now,
      })),
    );
  });
}
