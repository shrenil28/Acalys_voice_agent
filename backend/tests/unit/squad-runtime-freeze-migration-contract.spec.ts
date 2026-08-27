import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const sql = await readFile(new URL("../../migrations/0039_freeze_squad_execution_configuration.sql", import.meta.url), "utf8");

describe("Squad execution-configuration freeze migration", () => {
  it("persists immutable Squad overrides and policy in the Call runtime resolution", () => {
    expect(sql).toContain("ADD COLUMN squad_overrides jsonb NOT NULL");
    expect(sql).toContain("ADD COLUMN squad_policy jsonb NOT NULL");
    expect(sql).toContain("call_runtime_resolutions_squad_overrides_object_chk");
    expect(sql).toContain("call_runtime_resolutions_squad_policy_object_chk");
  });

  it("records that admitted members own overrides and transient definitions", () => {
    expect(sql).toContain("per-member overrides and transient definitions");
  });

  it("validates Call entry identity at admission without pinning future Squad order", () => {
    expect(sql).toContain("DROP CONSTRAINT IF EXISTS calls_squad_entry_identity_fk");
    expect(sql).toContain("enforce_call_squad_entry_identity");
    expect(sql).toContain("calls_squad_entry_identity_guard_trigger");
    expect(sql).toContain("BEFORE INSERT ON calls");
    expect(sql).toContain("s.deleted_at IS NULL");
  });
});
