import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const sql = await readFile(new URL("../../migrations/0015_calls_squad_target.sql", import.meta.url), "utf8");

describe("Phase 1B.1 Squad Call migration invariants", () => {
  it("keeps Squad ownership tenant-bound and target shape explicit", () => {
    expect(sql).toContain("squads_entry_assistant_org_fk");
    expect(sql).toContain("calls_squad_entry_identity_fk");
    expect(sql).toContain("calls_target_identity_chk");
    expect(sql).toContain("(target_kind = 'assistant' AND squad_id IS NULL)");
    expect(sql).toContain("(target_kind = 'squad' AND squad_id IS NOT NULL)");
  });

  it("makes the newly introduced target columns immutable after creation", () => {
    expect(sql).toContain("enforce_call_target_identity_immutable");
    expect(sql).toContain("AFTER UPDATE OF target_kind, squad_id ON calls");
    expect(sql).toContain("NEW.target_kind IS DISTINCT FROM OLD.target_kind");
    expect(sql).toContain("NEW.squad_id IS DISTINCT FROM OLD.squad_id");
    expect(sql).toContain("call request identity is immutable");
  });

  it("matches the canonical Squad name and query-index contract", () => {
    expect(sql).toContain("char_length(trim(name)) BETWEEN 1 AND 120");
    expect(sql).toContain("ON squads (org_id, created_at)");
    expect(sql).toContain("ON squads (org_id, entry_assistant_id)");
    expect(sql).toContain("ON squads (org_id, name)");
    expect(sql).toContain("ON calls (org_id, squad_id, created_at)");
  });
});
