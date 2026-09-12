import { describe, expect, it } from "vitest";
import {
  buildCallInputOverrides,
  deepMergeOverrides,
  effectiveContactOverrides,
} from "../../src/modules/campaigns/campaign-variables.js";
import { RuntimeVariableBag, readVariableValues } from "../../src/modules/runtime/runtime-variable-bag.js";

/**
 * The point of these tests is not that a merge function merges. It is that a Campaign's
 * variables arrive in the EXISTING variable system with the existing protections intact --
 * which is the whole reason Campaigns has no templating engine of its own.
 */

describe("deep merge", () => {
  it("merges nested objects key by key rather than replacing the branch", () => {
    const merged = deepMergeOverrides(
      { variableValues: { tier: "gold", region: "eu" } },
      { variableValues: { region: "us" } },
    );
    expect(merged).toEqual({ variableValues: { tier: "gold", region: "us" } });
  });

  it("replaces an array instead of concatenating or index-merging it", () => {
    // A per-contact list is a statement about that contact. Index-merging it with a campaign
    // default produces a list nobody wrote.
    const merged = deepMergeOverrides({ tags: ["a", "b", "c"] }, { tags: ["z"] });
    expect(merged).toEqual({ tags: ["z"] });
  });

  it("treats undefined on the right as 'not specified here', not as an erasure", () => {
    const merged = deepMergeOverrides({ tier: "gold" }, { tier: undefined });
    expect(merged).toEqual({ tier: "gold" });
  });

  it("lets an explicit null replace, because that is a value somebody wrote", () => {
    expect(deepMergeOverrides({ tier: "gold" }, { tier: null })).toEqual({ tier: null });
  });

  it("drops prototype-mutating keys from either side", () => {
    const merged = deepMergeOverrides(
      JSON.parse('{"__proto__": {"polluted": true}, "keep": 1}'),
      JSON.parse('{"constructor": {"bad": true}, "also": 2}'),
    );
    expect(merged).toEqual({ keep: 1, also: 2 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not mutate either input", () => {
    const base = { variableValues: { a: 1 } };
    const over = { variableValues: { b: 2 } };
    deepMergeOverrides(base, over);
    expect(base).toEqual({ variableValues: { a: 1 } });
    expect(over).toEqual({ variableValues: { b: 2 } });
  });

  it("stops rather than recursing without bound on deeply nested input", () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 40; index += 1) deep = { nested: deep };
    expect(() => deepMergeOverrides(deep, deep)).not.toThrow();
  });
});

describe("precedence", () => {
  it("gives the contact the last word over the campaign", () => {
    const merged = effectiveContactOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: { variableValues: { tier: "standard", brand: "Acalys" } },
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { tier: "gold" } },
      contactSquadOverrides: {},
    });
    expect(readVariableValues(merged)).toEqual({ tier: "gold", brand: "Acalys" });
  });

  it("chooses the side by the campaign's TARGET, not by whichever happens to be populated", () => {
    // A stray field on the wrong side must not take effect. Choosing by "non-empty" would let
    // squadOverrides silently drive an assistant campaign.
    const merged = effectiveContactOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: { variableValues: { wrong: "side" } },
      contactAssistantOverrides: {},
      contactSquadOverrides: { variableValues: { alsoWrong: "side" } },
    });
    expect(readVariableValues(merged)).toEqual({});
  });

  it("uses the squad side for a squad campaign", () => {
    const merged = effectiveContactOverrides({
      targetKind: "squad",
      campaignAssistantOverrides: { variableValues: { ignored: true } },
      campaignSquadOverrides: { variableValues: { tier: "standard" } },
      contactAssistantOverrides: {},
      contactSquadOverrides: { variableValues: { tier: "gold" } },
    });
    expect(readVariableValues(merged)).toEqual({ tier: "gold" });
  });
});

describe("personalization", () => {
  it("makes the contact's name available as {{name}} without a duplicate CSV column", () => {
    const overrides = buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: {},
      contactAssistantOverrides: {},
      contactSquadOverrides: {},
      contactName: "Ada",
    });
    expect(readVariableValues(overrides)).toEqual({ name: "Ada" });
  });

  it("lets an explicit variable win over the derived one", () => {
    const overrides = buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { name: "Preferred" } },
      contactSquadOverrides: {},
      contactName: "Ada",
    });
    expect(readVariableValues(overrides)).toEqual({ name: "Preferred" });
  });

  it("leaves non-variable override configuration untouched", () => {
    const overrides = buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: { firstMessage: "Hello" },
      campaignSquadOverrides: {},
      contactAssistantOverrides: {},
      contactSquadOverrides: {},
      contactName: "Ada",
    });
    expect(overrides.firstMessage).toBe("Hello");
  });
});

describe("arrival in the existing variable system", () => {
  /**
   * This is the test the design exists for. The merged object is fed to the bag exactly as
   * `RuntimeSession` feeds a hand-made Call's overrides -- same source, same trust -- so
   * everything the bag already guarantees is guaranteed here without Campaigns restating it.
   */
  function bagFor(overrides: Record<string, unknown>): RuntimeVariableBag {
    const bag = new RuntimeVariableBag();
    bag.merge({
      call: { id: "call_authoritative" },
      customer: { number: "+14155550100" },
    }, { source: "SYSTEM", trust: "server", allowProtected: true, operationId: "call-built-ins" });
    bag.merge(readVariableValues(overrides), { source: "CALL_INPUT", trust: "operator", operationId: "call-input" });
    return bag;
  }

  it("delivers campaign and contact variables to the bag", () => {
    const bag = bagFor(buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: { variableValues: { brand: "Acalys" } },
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { orderId: "A-7" } },
      contactSquadOverrides: {},
      contactName: "Ada",
    }));
    const values = bag.snapshot() as Record<string, unknown>;
    expect(values.brand).toBe("Acalys");
    expect(values.orderId).toBe("A-7");
    expect(values.name).toBe("Ada");
  });

  it("cannot overwrite the server-owned call identity", () => {
    // A contact variable named `call` must not be able to restate which Call this is. The bag
    // enforces that by trust, and Campaigns inherits it rather than re-implementing it.
    const bag = bagFor(buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { call: { id: "call_spoofed" } } },
      contactSquadOverrides: {},
    }));
    const values = bag.snapshot() as { call?: { id?: string } };
    expect(values.call?.id).toBe("call_authoritative");
  });

  it("cannot overwrite the authoritative customer destination", () => {
    const bag = bagFor(buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { customer: { number: "+19995551234" } } },
      contactSquadOverrides: {},
    }));
    const values = bag.snapshot() as { customer?: { number?: string } };
    expect(values.customer?.number).toBe("+14155550100");
  });
});
