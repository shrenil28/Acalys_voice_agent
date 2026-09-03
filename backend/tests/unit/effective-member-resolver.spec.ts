import { describe, expect, it } from "vitest";
import {
  resolveEffectiveSquadMember,
} from "../../src/modules/runtime/effective-member/effective-member-resolver.js";
import {
  LAYER_TIER,
  OVERRIDE_PRECEDENCE,
  OVERRIDE_TIERS,
} from "../../src/modules/runtime/effective-member/override-contracts.js";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";

/**
 * Phase C.1 -- the canonical effective-member resolver, with no database in sight.
 *
 * The invariant this suite protects:
 *
 *   base < member tier < squad-global tier -- THE GLOBAL TIER WINS, matching Vapi's published
 *   contract and what Acalys already ships. A named merge semantic per field, no generic deep
 *   merge anywhere. Precedence decides which VALUE wins; it never decides what a value is WORTH.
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
    it("declares the tiers and the layer order as the single source of the rule", () => {
      // Pinned as data: the resolver walks these arrays, so reordering either IS a precedence
      // change and has to be a deliberate one.
      expect([...OVERRIDE_TIERS]).toEqual(["base", "member", "squadGlobal"]);
      expect([...OVERRIDE_PRECEDENCE]).toEqual([
        "base", "memberOverrides", "destinationAssistant", "squadMembersOverrides", "destinationSquad",
      ]);
      // A destination refines the tier it belongs to; it is not a tier of its own.
      expect(LAYER_TIER.destinationAssistant).toBe("member");
      expect(LAYER_TIER.destinationSquad).toBe("squadGlobal");
    });

    it("returns the base untouched when no layer states anything", () => {
      const base = baseSnapshot();
      const result = resolveEffectiveSquadMember({ base });
      expect(result.snapshot).toEqual(base);
      expect(result.provenance).toEqual([]);
      expect(result.rejected).toEqual([]);
      expect(result.variableLayers).toEqual([]);
    });

    it("applies a member override over the base", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { voice: { voiceId: "member-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("member-voice");
      // Unstated keys inherit rather than vanish.
      expect(result.snapshot.voice.provider).toBe("acalys");
      expect(result.snapshot.voice.name).toBe("Elliot");
    });

    it("lets the squad-wide layer BEAT the member override", () => {
      /**
       * The governing assertion of this file, and a deliberate reversal of this resolver's first
       * draft.
       *
       * Vapi applies `members[n].assistantOverrides` first and `membersOverrides` globally on
       * top, so the squad-wide layer wins on overlap. Acalys already shipped and tested exactly
       * this for `variableValues`; making it the rule for every field is parity and continuity
       * at once rather than a trade between them.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { voice: { voiceId: "member-voice" } },
        squadMembersOverrides: { voice: { voiceId: "squad-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("squad-voice");
      expect(result.provenance).toContainEqual({
        field: "voice", contributors: ["base", "memberOverrides", "squadMembersOverrides"],
      });
    });

    it("keeps a member key the squad-wide layer does not state", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { voice: { voiceId: "member-voice", name: "Member" } },
        squadMembersOverrides: { voice: { voiceId: "squad-voice" } },
      });
      expect(result.snapshot.voice.voiceId).toBe("squad-voice");
      // Global-wins settles CONFLICTS; it does not discard the member layer wholesale.
      expect(result.snapshot.voice.name).toBe("Member");
    });

    it("lets a Squad destination refine the global tier, still above the member tier", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { voice: { voiceId: "member-voice" } },
        squadMembersOverrides: { voice: { voiceId: "squad-voice" } },
        arrival: { kind: "squad-destination", squadOverrides: { voice: { voiceId: "destination-voice" } } },
      });
      // Vapi maps a Squad destination's squadOverrides onto the destination Squad's
      // membersOverrides, so it is a more local GLOBAL layer -- not a tier above it.
      expect(result.snapshot.voice.voiceId).toBe("destination-voice");
    });

    it("lets an Assistant destination refine the MEMBER tier, so the global tier still wins", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { voice: { voiceId: "member-voice" } },
        squadMembersOverrides: { voice: { voiceId: "squad-voice" } },
        arrival: { kind: "assistant-destination", assistantOverrides: { voice: { voiceId: "destination-voice" } } },
      });
      // The destination refines the member tier and therefore loses to the global tier. A
      // universal "most local wins" chain would answer "destination-voice" here and break parity.
      expect(result.snapshot.voice.voiceId).toBe("squad-voice");
    });

    it("applies an Assistant destination over the member's own override within their shared tier", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { voice: { voiceId: "member-voice", name: "Member" } },
        arrival: { kind: "assistant-destination", assistantOverrides: { voice: { voiceId: "destination-voice" } } },
      });
      expect(result.snapshot.voice.voiceId).toBe("destination-voice");
      expect(result.snapshot.voice.name).toBe("Member");
    });

    it("ignores a destination surface that does not belong to how the member was reached", () => {
      /**
       * The union makes the wrong combination unsayable at the type level; this pins the runtime
       * consequence. An Assistant destination has no `squadOverrides` surface in Vapi, so one
       * arriving through that route contributes nothing rather than being applied anyway.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        arrival: { kind: "assistant-destination", assistantOverrides: null },
      });
      expect(result.snapshot.voice.voiceId).toBe("elliot-acalys-001");
      expect(result.provenance).toEqual([]);
    });

    it("ignores a stray assistantOverrides riding on a Squad destination", () => {
      /**
       * The union forbids this combination at the type level, but the DATABASE does not: every
       * row in `squad_handoff_destinations` carries BOTH `assistant_overrides` and
       * `squad_overrides`, so the C.6 wiring will hold both and must choose. Reading whichever
       * happens to be populated -- rather than the one the destination KIND defines -- is the
       * shape of that mistake, and it was invisible until this test existed: the mutation that
       * drops the kind check produced zero failures, because nothing constructed the pair.
       *
       * Vapi defines these as different destination surfaces. A Squad destination's surface is
       * `squadOverrides`; a stray `assistantOverrides` beside it is not part of the contract and
       * must not be silently promoted into the member tier.
       */
      const arrival = {
        kind: "squad-destination",
        squadOverrides: { voice: { voiceId: "destination-squad" } },
        assistantOverrides: { voice: { voiceId: "stray-assistant" } },
      } as unknown as Parameters<typeof resolveEffectiveSquadMember>[0]["arrival"];

      const result = resolveEffectiveSquadMember({ base: baseSnapshot(), arrival });
      expect(result.snapshot.voice.voiceId).toBe("destination-squad");
      expect(result.provenance.find((entry) => entry.field === "voice")?.contributors)
        .toEqual(["base", "destinationSquad"]);
    });

    it("never mutates the inputs it was given", () => {
      const base = baseSnapshot();
      const frozenBaseVoice = { ...base.voice };
      const squadMembersOverrides = { voice: { voiceId: "squad-voice" } };
      resolveEffectiveSquadMember({ base, squadMembersOverrides });
      expect(base.voice).toEqual(frozenBaseVoice);
      expect(squadMembersOverrides).toEqual({ voice: { voiceId: "squad-voice" } });
    });

    it("applies global-wins to EVERY field family, not just variables", () => {
      /**
       * One precedence engine. Before this round `variableValues` was global-wins in the runtime
       * while every other field was resolved by nothing at all, so "the rule" had exactly one
       * instance and no way to be inconsistent. Now it has many.
       */
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: {
          name: "member-name",
          model: { temperature: 0.1 },
          voice: { voiceId: "member-voice" },
          transcriber: { language: "en-GB" },
          analysis: { summaryPrompt: "member summary" },
          advanced: { recordingEnabled: false, fullMessageHistoryEnabled: false },
        },
        squadMembersOverrides: {
          name: "squad-name",
          model: { temperature: 0.9 },
          voice: { voiceId: "squad-voice" },
          transcriber: { language: "fr-FR" },
          analysis: { summaryPrompt: "squad summary" },
          advanced: { recordingEnabled: true, fullMessageHistoryEnabled: true },
        },
      });
      expect(result.snapshot.name).toBe("squad-name");
      expect(result.snapshot.model.temperature).toBe(0.9);
      expect(result.snapshot.voice.voiceId).toBe("squad-voice");
      expect(result.snapshot.transcriber.language).toBe("fr-FR");
      expect(result.snapshot.analysis.summaryPrompt).toBe("squad summary");
      expect(result.snapshot.advanced.recordingEnabled).toBe(true);
      expect(result.snapshot.advanced.fullMessageHistoryEnabled).toBe(true);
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
        squadMembersOverrides: { model: { temperature: 0.1 } },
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
        memberOverrides: { "tools:append": [tool("member_tool")] },
        squadMembersOverrides: { "tools:append": [tool("squad_tool")] },
        arrival: { kind: "squad-destination", squadOverrides: { "tools:append": [tool("destination_tool")] } },
      });
      // Application order, which for an append IS the resulting order.
      expect(result.snapshot.tools.map((entry) => entry.name))
        .toEqual(["base_tool", "member_tool", "squad_tool", "destination_tool"]);
    });

    it("drops only the malformed entries of an append, and says so", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(),
        memberOverrides: { "tools:append": [tool("good_tool"), { type: "function" }] },
      });
      expect(result.snapshot.tools.map((entry) => entry.name)).toEqual(["good_tool"]);
      expect(result.rejected).toContainEqual(expect.objectContaining({
        field: "tools:append", reason: "invalid_shape", layer: "memberOverrides",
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
        squadMembersOverrides: { variableValues: { accountId: "squad", tier: "gold" } },
        memberOverrides: { variableValues: { accountId: "member" } },
      });
      // NOT merged into one object: flattening would destroy the provenance the bag enforces on.
      expect(result.variableLayers).toEqual([
        { layer: "memberOverrides", source: "MEMBER_OVERRIDE", trust: "operator", values: { accountId: "member" } },
        { layer: "squadMembersOverrides", source: "SQUAD_OVERRIDE", trust: "operator", values: { accountId: "squad", tier: "gold" } },
      ]);
      // Ordered lowest-precedence first, which is what makes the later layer win at equal trust.
      expect(result.variableLayers.map((entry) => entry.layer))
        .toEqual(["memberOverrides", "squadMembersOverrides"]);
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
        memberOverrides: { variableValues: { a: 1 } },
        squadMembersOverrides: { variableValues: { a: 2 } },
        arrival: { kind: "squad-destination", squadOverrides: { variableValues: { a: 3 } } },
      });
      expect(result.variableLayers.map((entry) => entry.trust)).toEqual(["operator", "operator", "operator"]);
      // And none of them is `server`, which is reserved for values the platform itself derives.
      expect(result.variableLayers.every((entry) => entry.trust !== "server")).toBe(true);
    });

    it("copies variable values rather than aliasing the caller's object", () => {
      const squadMembersOverrides = { variableValues: { accountId: "squad" } };
      const result = resolveEffectiveSquadMember({ base: baseSnapshot(), squadMembersOverrides });
      (result.variableLayers[0]!.values as Record<string, unknown>).accountId = "mutated";
      expect(squadMembersOverrides.variableValues.accountId).toBe("squad");
    });
  });

  describe("nothing is applied silently, and nothing is dropped silently", () => {
    it("reports an unknown field instead of ignoring it", () => {
      const result = resolveEffectiveSquadMember({
        base: baseSnapshot(), memberOverrides: { notARealField: true },
      });
      expect(result.rejected).toContainEqual(expect.objectContaining({
        layer: "memberOverrides", field: "notARealField", reason: "unknown_field",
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
