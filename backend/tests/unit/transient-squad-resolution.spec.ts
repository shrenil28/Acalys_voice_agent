import { describe, expect, it } from "vitest";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";

/**
 * C.4D Task 3A — a transient Squad is identified by what it IS, and can say everything a saved
 * Squad can say.
 *
 * Two gates, both deliberate:
 *
 *   Acalys invariant   an inline definition is Call-owned frozen input, never a live lookup
 *   Vapi parity        `CreateSquadDTO` carries `membersOverrides` whether saved or inline, so a
 *                      definition Vapi accepts must not be rejected here
 */

const snapshot = (prompt: string) => ({
  schemaVersion: 2, name: prompt, reusableTools: [], tools: [], files: [],
  transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
  model: {
    provider: "openai", model: "m", temperature: 0, systemPrompt: prompt,
    firstMessage: "", firstMessageMode: "user-speaks-first",
  },
  voice: { provider: "openai", voiceId: "v", name: prompt },
  analysis: {
    structuredDataSchema: "", summaryPrompt: "",
    successEvaluationPrompt: "", successEvaluationRubric: "Checklist",
  },
  advanced: {
    silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off",
    recordingEnabled: false, privacyMode: false,
  },
});

/** Every transient resolution is now an ADMISSION operation, scoped to an org and a source. */
function resolveTransient(
  resolver: RuntimeSquadResolutionService, definition: Record<string, unknown>,
) {
  return resolver.resolveTransientSquad({ orgId: "org_1", source: "web", definition });
}

function service(): RuntimeSquadResolutionService {
  // Only the transient path is exercised, and it touches neither collaborator.
  return new RuntimeSquadResolutionService(null as never, null as never, null as never);
}

const definition = (over: Record<string, unknown> = {}) => ({
  members: [{ memberName: "specialist", assistant: snapshot("A") }],
  ...over,
});

describe("transient Squad resolution", () => {
  it("distinguishes two Squads whose entry members share a name", async () => {
    // THE ambiguity C.4D exists to remove. Both call their entry member `specialist`; only the
    // configuration differs, and identity must follow the configuration.
    const resolver = service();
    const one = await resolveTransient(resolver, {
      members: [{ memberName: "specialist", assistant: snapshot("A") }],
    });
    const two = await resolveTransient(resolver, {
      members: [{ memberName: "specialist", assistant: snapshot("B") }],
    });
    expect(one.entryMemberName).toBe(two.entryMemberName);
    expect(one.squadId).not.toBe(two.squadId);
  });

  it("gives the same definition the same identity, whatever the key order", async () => {
    // Replay safety: a caller reserializing an identical payload must not mint a new identity.
    const resolver = service();
    const a = await resolveTransient(resolver, {
      entryMemberName: "specialist",
      members: [{ memberName: "specialist", assistant: snapshot("A") }],
    });
    const b = await resolveTransient(resolver, {
      members: [{ memberName: "specialist", assistant: snapshot("A") }],
      entryMemberName: "specialist",
    });
    expect(a.squadId).toBe(b.squadId);
  });

  it("accepts membersOverrides and carries it as the Squad-global tier", async () => {
    // Previously rejected outright by a strict schema, so a Vapi-valid definition could not even
    // be parsed here -- and an input we refuse to parse is one an arrival cannot freeze.
    const resolver = service();
    const graph = await resolveTransient(resolver, definition({
      membersOverrides: { variableValues: { tier: "gold" } },
    }));
    expect(graph.overrides).toEqual({ variableValues: { tier: "gold" } });
  });

  it("keeps membersOverrides part of the definition's identity", async () => {
    // Two Squads differing ONLY in the global tier are different Squads.
    const resolver = service();
    const plain = await resolveTransient(resolver, definition());
    const overridden = await resolveTransient(resolver, definition({
      membersOverrides: { variableValues: { tier: "gold" } },
    }));
    expect(plain.squadId).not.toBe(overridden.squadId);
  });

  it("defaults the global tier to empty rather than undefined", async () => {
    const graph = await resolveTransient(service(), definition());
    expect(graph.overrides).toEqual({});
  });

  it("carries member-level overrides separately from the global tier", async () => {
    // The two tiers must stay distinguishable, because the canonical resolver applies the
    // global one LAST and collapsing them here would silently change precedence.
    const graph = await resolveTransient(service(), {
      members: [{
        memberName: "specialist", assistant: snapshot("A"),
        assistantOverrides: { variableValues: { tier: "silver" } },
      }],
      membersOverrides: { variableValues: { tier: "gold" } },
    });
    expect(graph.members[0]!.assistantOverrides).toEqual({ variableValues: { tier: "silver" } });
    expect(graph.overrides).toEqual({ variableValues: { tier: "gold" } });
  });

  it("still refuses an unknown key", async () => {
    // Widening the language for `membersOverrides` must not turn the schema permissive.
    await expect(resolveTransient(service(), definition({ notAThing: 1 })))
      .rejects.toMatchObject({ code: "TRANSIENT_SQUAD_INVALID" });
  });

  it("still refuses a definition whose entry member does not exist", async () => {
    await expect(resolveTransient(service(), definition({ entryMemberName: "nobody" })))
      .rejects.toMatchObject({ code: "TRANSIENT_SQUAD_ENTRY_MISSING" });
  });

  it("carries no limits of its own", async () => {
    // ACALYS_POLICY, recorded in the Task 3 audit: the admitted Squad's policy governs the whole
    // Call, so an inline definition cannot raise a ceiling the operator set.
    const graph = await resolveTransient(service(), definition());
    expect(graph.policy).toEqual({});
  });
});
