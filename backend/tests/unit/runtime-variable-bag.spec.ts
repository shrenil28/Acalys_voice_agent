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

  /**
   * Vapi's own model: values injected at call creation are Tier 1 "for the entire call", and the
   * bag should be treated as immutable mid-call for security purposes. Handoff arguments and
   * extraction are Tier 3 and explicitly "not a security boundary".
   *
   * PROTECTED_ROOTS only defends the signalling namespaces (`call`, `customer`, ...). An
   * operator value injected under an ORDINARY name -- which is exactly what call-creation
   * variableValues are for -- has no namespace to hide behind, so trust is the only thing that
   * can defend it.
   */
  it("does not let a model-derived write silently replace an operator value", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ accountId: "TRUSTED-123", tier: "gold" }, { source: "CALL_INPUT", trust: "operator" });

    const accepted = bag.set("accountId", "ATTACKER-999", {
      source: "HANDOFF_ARGUMENT", trust: "model", operationId: "handoff:1",
    });

    expect(accepted).toBe(false);
    expect(bag.snapshot()).toMatchObject({ accountId: "TRUSTED-123", tier: "gold" });
  });

  it("does not let extraction downgrade an operator value either", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ orderId: "OP-1" }, { source: "CALL_INPUT", trust: "operator" });
    bag.merge({ orderId: "MODEL-1" }, { source: "HANDOFF_EXTRACTION", trust: "model" });
    expect(bag.snapshot()).toMatchObject({ orderId: "OP-1" });
  });

  it("still lets a model value create a name nobody trusted yet, and refine its own", () => {
    // Non-vacuity: the rule is about DEFENDING trusted names, not freezing the bag.
    const bag = new RuntimeVariableBag();
    expect(bag.set("intent", "billing", { source: "HANDOFF_ARGUMENT", trust: "model" })).toBe(true);
    expect(bag.set("intent", "refunds", { source: "HANDOFF_EXTRACTION", trust: "model" })).toBe(true);
    expect(bag.snapshot()).toMatchObject({ intent: "refunds" });
  });

  it("lets a more trusted writer correct a less trusted one", () => {
    const bag = new RuntimeVariableBag();
    bag.set("accountId", "GUESSED", { source: "HANDOFF_ARGUMENT", trust: "model" });
    expect(bag.set("accountId", "AUTHORITATIVE", { source: "CALL_INPUT", trust: "operator" })).toBe(true);
    expect(bag.snapshot()).toMatchObject({ accountId: "AUTHORITATIVE" });
  });

  it("cannot get underneath a trusted value by writing a deeper path", () => {
    const bag = new RuntimeVariableBag();
    bag.merge({ account: { id: "TRUSTED", tier: "gold" } }, { source: "CALL_INPUT", trust: "operator" });
    // `account.id` has no provenance entry of its own -- only `account` does -- so an
    // exact-path check would wave this through.
    expect(bag.set("account.id", "FORGED", { source: "HANDOFF_ARGUMENT", trust: "model" })).toBe(false);
    expect(bag.snapshot()).toMatchObject({ account: { id: "TRUSTED", tier: "gold" } });
  });

  it("cannot replace a subtree containing a trusted value by writing the parent", () => {
    const bag = new RuntimeVariableBag();
    bag.set("account.id", "TRUSTED", { source: "CALL_INPUT", trust: "operator" });
    expect(bag.set("account", { id: "FORGED" }, { source: "HANDOFF_EXTRACTION", trust: "model" })).toBe(false);
    expect(bag.snapshot()).toMatchObject({ account: { id: "TRUSTED" } });
  });

  it("keeps a tool response below an operator value but above a model guess", () => {
    // "Only as trusted as the tool that produced them": server-fetched, third-party authored.
    const bag = new RuntimeVariableBag();
    bag.merge({ email: "ops@example.com" }, { source: "CALL_INPUT", trust: "operator" });
    expect(bag.set("email", "tool@example.com", { source: "TOOL_EXTRACTION", trust: "external" })).toBe(false);

    bag.set("guess", "model-said", { source: "HANDOFF_ARGUMENT", trust: "model" });
    expect(bag.set("guess", "tool-said", { source: "TOOL_EXTRACTION", trust: "external" })).toBe(true);
    expect(bag.snapshot()).toMatchObject({ email: "ops@example.com", guess: "tool-said" });
  });
});
