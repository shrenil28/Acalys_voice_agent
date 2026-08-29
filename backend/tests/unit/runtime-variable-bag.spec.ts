import { describe, expect, it } from "vitest";
import { RuntimeVariableBag } from "../../src/modules/runtime/runtime-variable-bag.js";

describe("RuntimeVariableBag", () => {
  it("applies explicit precedence while protecting trusted namespaces", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ call: { id: "call_real" }, customer: { name: "Ada" } }, {
      source: "SYSTEM", trust: "server", allowProtected: true,
    });
    bag.merge({ color: "blue", call: { id: "forged" } }, { source: "SQUAD_OVERRIDE", trust: "operator" });
    bag.merge({ color: "green" }, { source: "MEMBER_OVERRIDE", trust: "operator" });
    bag.merge({ color: "gold" }, { source: "CALL_INPUT", trust: "operator" });

    expect(bag.snapshot(new Date("2026-08-28T10:11:12Z"))).toMatchObject({
      call: { id: "call_real" }, customer: { name: "Ada" }, color: "gold",
      now: "2026-08-28T10:11:12.000Z", date: "2026-08-28", time: "10:11:12",
    });
  });

  it("makes repeated operations idempotent and records source/trust without values", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ patientId: "one" }, { source: "HANDOFF_EXTRACTION", trust: "model", operationId: "handoff:1" });
    bag.merge({ patientId: "two" }, { source: "HANDOFF_EXTRACTION", trust: "model", operationId: "handoff:1" });
    expect(bag.artifactValues()).toEqual({ patientId: "one" });
    expect(bag.provenance().patientId).toEqual([expect.objectContaining({ source: "HANDOFF_EXTRACTION", trust: "model" })]);
    expect(JSON.stringify(bag.provenance())).not.toContain("one");
  });

  /**
   * Requirement H: a replayed write must not be applied twice.
   *
   * `merge` guarded this; `set` accepted an operationId and ignored it, so both of its call
   * sites -- handoff aliases and tool response extraction -- were unguarded while READING as
   * guarded. A duplicate tool callback therefore re-applied its extraction, and a
   * self-referential alias compounded on replay.
   */
  it("ignores a repeated set carrying an operation it has already applied", () => {
    const bag = new RuntimeVariableBag();
    bag.set("userId", "usr_1", { source: "TOOL_EXTRACTION", trust: "external", operationId: "tool:call_1:userId" });
    bag.set("userId", "usr_2", { source: "TOOL_EXTRACTION", trust: "external", operationId: "tool:call_1:userId" });

    expect(bag.artifactValues()).toEqual({ userId: "usr_1" });
    // Provenance must not record a write that did not happen.
    expect(bag.provenance().userId).toHaveLength(1);
  });

  it("does not compound a self-referential alias when its handoff is replayed", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ note: "x" }, { source: "CALL_INPUT", trust: "operator" });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      bag.set("note", `${bag.snapshot().note as string}!`, {
        source: "ALIAS", trust: "operator", operationId: "handoff-alias:1:note",
      });
    }

    expect(bag.artifactValues()).toEqual({ note: "x!" });
  });

  it("still writes every key of one merge that shares a single operation id", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ a: 1, b: 2, c: 3 }, { source: "CALL_INPUT", trust: "operator", operationId: "call-input" });

    // The guard must live at the operation boundary, not on each key inside it.
    expect(bag.artifactValues()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("lets an unguarded set overwrite, since no operation identity was claimed", () => {
    const bag = new RuntimeVariableBag();
    bag.set("tier", "silver", { source: "CALL_INPUT", trust: "operator" });
    bag.set("tier", "gold", { source: "CALL_INPUT", trust: "operator" });

    expect(bag.artifactValues()).toEqual({ tier: "gold" });
  });

  it("drops prototype keys and refuses writes to dynamic clock variables", () => {
    const bag = new RuntimeVariableBag();
    bag.merge(JSON.parse('{"safe":1,"__proto__":{"polluted":true},"now":"forged"}'), {
      source: "CALL_INPUT", trust: "operator",
    });
    expect(bag.artifactValues()).toEqual({ safe: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
