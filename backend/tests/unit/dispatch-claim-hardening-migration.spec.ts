import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const sql = await readFile(new URL("../../migrations/0016_dispatch_claim_hardening.sql", import.meta.url), "utf8");

describe("dispatch claim hardening migration", () => {
  it("keeps scheduled Call eligibility authoritative over mutable job timing", () => {
    expect(sql).toContain("parent_schedule_earliest");
    expect(sql).toContain("parent_status = 'scheduled'");
    expect(sql).toContain("NEW.next_eligible_at < parent_schedule_earliest");
    expect(sql).toContain("scheduled dispatch job cannot become eligible before call schedule_earliest_at");
    expect(sql).toContain("ERRCODE = '23514'");
  });

  it("serializes allocation changes against the active capacity count", () => {
    expect(sql).toContain("enforce_organization_concurrency_allocation");
    expect(sql).toContain("WHERE org_id = NEW.org_id AND released_at IS NULL");
    expect(sql).toContain("NEW.concurrency_limit < active_count");
    expect(sql).toContain("organization concurrency limit cannot be below active lease count");
    expect(sql).toContain("BEFORE UPDATE OF org_id, concurrency_limit");
  });

  it("does not introduce provider or transport coupling", () => {
    for (const forbidden of ["livekit", "twilio", "telnyx", "deepgram", "elevenlabs", "openai", "anthropic", "sip"]) {
      expect(sql.toLowerCase()).not.toContain(forbidden);
    }
  });
});
