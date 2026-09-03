import { describe, expect, it } from "vitest";
import {
  resolveEffectiveSquadMember,
} from "../../src/modules/runtime/effective-member/effective-member-resolver.js";
import {
  OVERRIDE_PRECEDENCE,
} from "../../src/modules/runtime/effective-member/override-contracts.js";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";

/**
 * Phase C.1 -- the canonical effective-member resolver, with no database in sight.
 *
 * The invariant this suite protects:
 *
 *   base < squadDefaults < member < destination, MOST SPECIFIC WINS, with a named merge
 *   semantic per field and no generic deep merge anywhere. Precedence decides which VALUE wins;
 *   it never decides what a value is WORTH.
 */

function baseSnapshot(overrides: Record<string, unknown> = {}): AssistantVersionSnapshot {
  return {
    schemaVersion: 2,
    name: "Base Assistant",
    transcriber: { provider: "deepgram", model: "Nova 3", language: "en-US" },
    model: {
      provider: "openai", model: "gpt-4o", temperature: 0.7,
      systemPrompt: "base prompt", firstMessage: "hello", firstMessageMode: "assistant-speaks-first",
    },
    voice: { provider: "acalys", voiceId: "elliot-acalys-001", name: "Elliot" },
    tools: [],
    analysis: {
      structuredDataSchema: "{}", summaryPrompt: "base summary",
      successEvaluationPrompt: "base success", successEvaluationRubric: "Checklist",
    },
    advanced: {
      silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off",
      recordingEnabled: true, privacyMode: false, fullMessageHistoryEnabled: false,
    },
    reusableTools: [],
    files: [],
    ...overrides,
  } as AssistantVersionSnapshot;
}

const tool = (name: string) => ({
  type: "function" as const, name, description: `${name} tool`, enabled: true,
});

describe("resolveEffectiveSquadMember", () => {
  describe("precedence", () => {
    it("declares most-specific-wins as the single source of the precedence rule", () => {
      // Pinned as data rather than prose: the resolver sorts by this array, so a reordering
      // here IS a precedence change and must be a deliberate one.
      expect([...OVERRIDE_PRECEDENCE]).toEqual(["base", "squadDefaults", "member", "destination"]);
    });

    it("returns the base untouched when no layer states anything", () => {
      const base = baseSnapshot();
      const result = resolveEffectiveSquadMember({ base });
      expect(result.snapshot).toEqual(base);
      expect(result.provenance).toEqual([]);
      expect(result.rejected).toEqual([]);
      expect(result.variableLayers).toEqual([]);
    });

    it("applies squad-wide defaults over the base", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { voice: { voiceId: "squad-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("squad-voice");
      // Unstated keys inherit rather than vanish.
      expect(result.snapshot.voice.provider).toBe("acalys");
      expect(result.snapshot.voice.name).toBe("Elliot");
    });

    it("lets a member override BEAT a squad-wide default", () => {
      /**
       * The Acalys divergence, and the single most important assertion in this file.
       *
       * Vapi's published prose applies `membersOverrides` globally AFTER member overrides, so
       * the squad-wide value would win here. Acalys deliberately does the opposite.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { voice: { voiceId: "squad-voice" } },
        memberOverrides: { voice: { voiceId: "member-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("member-voice");
      expect(result.provenance).toContainEqual({
        field: "voice", contributors: ["base", "squadDefaults", "member"],
      });
    });

    it("lets a destination override beat both", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { voice: { voiceId: "squad-voice" } },
        memberOverrides: { voice: { voiceId: "member-voice" } },
        destinationOverrides: { voice: { voiceId: "destination-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("destination-voice");
    });

    it("keeps a lower layer's field when a higher layer does not state it", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { voice: { voiceId: "squad-voice", name: "Squad" } },
        memberOverrides: { voice: { voiceId: "member-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("member-voice");
      // Stated only by the squad layer, and it survives the member layer entirely.
      expect(result.snapshot.voice.name).toBe("Squad");
    });

    it("never mutates the inputs it was given", () => {
      const base = baseSnapshot();
      const frozenBaseVoice = { ...base.voice };
      const squadDefaults = { voice: { voiceId: "squad-voice" } };
      resolveEffectiveSquadMember({ base, squadDefaults });
      expect(base.voice).toEqual(frozenBaseVoice);
      expect(squadDefaults).toEqual({ voice: { voiceId: "squad-voice" } });
    });
  });

  describe("per-field merge semantics", () => {
    it("replaces a scalar wholesale rather than merging it", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { name: "Member Name" },
      });
      expect(result.snapshot.name).toBe("Member Name");
    });

    it("merges each section independently of the others", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { model: { temperature: 0.1 } },
        memberOverrides: { voice: { voiceId: "member-voice" } },
      });
      expect(result.snapshot.model.temperature).toBe(0.1);
      // Untouched by a change to `model`.
      expect(result.snapshot.model.systemPrompt).toBe("base prompt");
      expect(result.snapshot.voice.voiceId).toBe("member-voice");
    });

    it("ACCUMULATES tools:append across every layer instead of overriding", () => {
      /**
       * Appending is not a conflict, so precedence has nothing to resolve. A squad-wide append
       * and a member append must BOTH apply, or "every member gets the escalation tool and
       * billing also gets the refund tool" is inexpressible.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot({ tools: [tool("base_tool")] }),
        squadDefaults: { "tools:append": [tool("squad_tool")] },
        memberOverrides: { "tools:append": [tool("member_tool")] },
        destinationOverrides: { "tools:append": [tool("destination_tool")] },
      });
      expect(result.snapshot.tools.map((entry) => entry.name))
        .toEqual(["base_tool", "squad_tool", "member_tool", "destination_tool"]);
    });

    it("drops only the malformed entries of an append, and says so", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { "tools:append": [tool("good_tool"), { type: "function" }] },
      });
      expect(result.snapshot.tools.map((entry) => entry.name)).toEqual(["good_tool"]);
      expect(result.rejected).toContainEqual(expect.objectContaining({
        field: "tools:append", reason: "invalid_shape", layer: "member",
      }));
    });

    it("treats null as CLEAR and omission as INHERIT", () => {
      /**
       * ACALYS_POLICY: Vapi publishes no null/reset semantic. Conflating the two would make
       * clearing a value impossible to express, and an operator writing `null` expecting a
       * reset would silently keep the old value.
       */
      const cleared = resolveEffectiveSquadMember({
        base: baseSnapshot({ model: { ...baseSnapshot().model, maxTokens: 500 } }),
        memberOverrides: { model: { maxTokens: null } },
      });
      expect(cleared.snapshot.model.maxTokens).toBeUndefined();

      const inherited = resolveEffectiveSquadMember({
        base: baseSnapshot({ model: { ...baseSnapshot().model, maxTokens: 500 } }),
        memberOverrides: { model: { temperature: 0.2 } },
      });
      expect(inherited.snapshot.model.maxTokens).toBe(500);
    });

    it("refuses a merged configuration the Assistant schema would have rejected", () => {
      // An override must not become a way to run configuration nothing ever validated.
      expect(() => resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { model: { temperature: 99 } },
      })).toThrow();
    });
  });

  describe("variables carry provenance, not precedence rank", () => {
    it("keeps each layer separate and ordered rather than flattening them", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { variableValues: { accountId: "squad", tier: "gold" } },
        memberOverrides: { variableValues: { accountId: "member" } },
      });
      // NOT merged into one object: flattening would destroy the provenance the bag enforces on.
      expect(result.variableLayers).toEqual([
        { layer: "squadDefaults", source: "SQUAD_OVERRIDE", trust: "operator", values: { accountId: "squad", tier: "gold" } },
        { layer: "member", source: "MEMBER_OVERRIDE", trust: "operator", values: { accountId: "member" } },
      ]);
      // Ordered lowest-precedence first, which is what makes the later layer win at equal trust.
      expect(result.variableLayers.map((entry) => entry.layer)).toEqual(["squadDefaults", "member"]);
    });

    it("gives every configuration layer the SAME trust regardless of precedence", () => {
      /**
       * The security invariant of this phase. Precedence and trust are independent: a
       * destination override does not become more trustworthy by sitting highest, and a
       * squad-wide default does not become less so by sitting lowest. All three are
       * operator-authored configuration.
       *
       * A resolver that derived trust from precedence rank would let the highest layer
       * overrule a value the variable bag is supposed to defend.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        squadDefaults: { variableValues: { a: 1 } },
        memberOverrides: { variableValues: { a: 2 } },
        destinationOverrides: { variableValues: { a: 3 } },
      });
      expect(result.variableLayers.map((entry) => entry.trust)).toEqual(["operator", "operator", "operator"]);
      // And none of them is `server`, which is reserved for values the platform itself derives.
      expect(result.variableLayers.every((entry) => entry.trust !== "server")).toBe(true);
    });

    it("copies variable values rather than aliasing the caller's object", () => {
      const squadDefaults = { variableValues: { accountId: "squad" } };
      const result = resolveEffectiveSquadMember({ base: baseSnapshot(), squadDefaults });
      (result.variableLayers[0]!.values as Record<string, unknown>).accountId = "mutated";
      expect(squadDefaults.variableValues.accountId).toBe("squad");
    });
  });

  describe("nothing is applied silently, and nothing is dropped silently", () => {
    it("reports an unknown field instead of ignoring it", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { notARealField: true },
      });
      expect(result.rejected).toContainEqual(expect.objectContaining({
        layer: "member", field: "notARealField", reason: "unknown_field",
      }));
    });

    it("reports a recognised-but-deferred field, naming where it lands", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { artifactPlan: { recordingEnabled: false } },
      });
      const rejection = result.rejected.find((entry) => entry.field === "artifactPlan");
      expect(rejection?.reason).toBe("deferred_to_later_phase");
      expect(rejection?.detail).toContain("advanced");
      // Deferred means NOT APPLIED -- the base value must be untouched.
      expect(result.snapshot.advanced.recordingEnabled).toBe(true);
    });

    it("reports a secret-bearing field under its own reason", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { server: { url: "https://example.invalid" } },
      });
      expect(result.rejected).toContainEqual(expect.objectContaining({
        field: "server", reason: "secret_bearing",
      }));
    });

    it("never puts an override VALUE into anything it reports", () => {
      const secret = "super-secret-token-value";
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { server: { url: secret }, credentials: [secret], unknownThing: secret },
      });
      // Rejections and provenance are safe to log; they name fields and reasons, never values.
      expect(JSON.stringify(result.rejected)).not.toContain(secret);
      expect(JSON.stringify(result.provenance)).not.toContain(secret);
    });

    it("rejects a section whose stated value is not an object", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { voice: "not-an-object" },
      });
      expect(result.rejected).toContainEqual(expect.objectContaining({
        field: "voice", reason: "invalid_shape",
      }));
      expect(result.snapshot.voice.voiceId).toBe("elliot-acalys-001");
    });

    it("refuses a whole value carrying a prototype-polluting key, at any depth", () => {
      /**
       * Refused WHOLE rather than sanitised, matching `RuntimeSquadResolutionService`, which
       * rejects an entire transient Assistant on the same grounds. Applying the innocent half of
       * a hostile document means deciding per field which half to trust.
       */
      const shallow = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: JSON.parse('{"voice":{"__proto__":{"polluted":true},"voiceId":"unsafe"}}'),
      });
      expect(shallow.snapshot.voice.voiceId).toBe("elliot-acalys-001");
      expect(shallow.rejected).toContainEqual(expect.objectContaining({
        field: "voice", reason: "invalid_shape",
      }));

      // A shallow scan would pass this one: the key is nested a level down, which is exactly
      // the shape that reaches an assignment.
      const nested = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: JSON.parse('{"voice":{"voiceId":{"__proto__":{"polluted":true}}}}'),
      });
      expect(nested.snapshot.voice.voiceId).toBe("elliot-acalys-001");
      expect(nested.rejected).toContainEqual(expect.objectContaining({
        field: "voice", reason: "invalid_shape",
      }));
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});
