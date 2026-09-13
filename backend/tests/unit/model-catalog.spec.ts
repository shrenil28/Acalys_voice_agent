import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, DEFAULT_TRANSCRIBER } from "../../src/modules/assistants/assistant.defaults.js";
import {
  CATALOGUED_KINDS,
  MODEL_CATALOG,
  PROVIDERS_WITHOUT_REFERENCE_LISTS,
  REFERENCE_PROVIDERS_NOT_YET_CATALOGUED,
  REFERENCE_PROVIDER_ALIASES,
  isCataloguedKind,
  modelCatalogFor,
} from "../../src/modules/model-catalog/model-registry.js";
import { REFERENCE_CATALOG, REFERENCE_SPEC } from "../../src/modules/model-catalog/reference-catalog.generated.js";
import { PROVIDER_REGISTRY, providerEntry } from "../../src/modules/provider-catalog/provider-registry.js";

const pairOf = (item: { kind: string; providerKey: string }) => `${item.kind}:${item.providerKey}`;

describe("model catalogue placement", () => {
  it("gives every model, transcriber and voice provider exactly one catalogue", () => {
    const expected = PROVIDER_REGISTRY
      .flatMap((entry) => entry.kinds.filter((served) => isCataloguedKind(served.kind)).map((served) => `${served.kind}:${entry.providerKey}`))
      .sort();
    const actual = MODEL_CATALOG.map(pairOf).sort();
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(actual.length);
  });

  it("places every reference provider exactly once: mapped to an Acalys provider, or scheduled with a reason", () => {
    // A provider the reference platform adds in a later spec fails here until somebody decides
    // where it belongs. Silently dropping it is how a capability goes missing.
    for (const reference of REFERENCE_CATALOG) {
      const label = `${reference.kind}:${reference.referenceProvider}`;
      const scheduled = REFERENCE_PROVIDERS_NOT_YET_CATALOGUED[reference.kind][reference.referenceProvider];
      const mapped = MODEL_CATALOG.filter((catalog) =>
        catalog.kind === reference.kind && catalog.source === "reference" && catalog.referenceProvider === reference.referenceProvider);
      if (scheduled) {
        expect(mapped, label).toHaveLength(0);
        expect(scheduled.length, label).toBeGreaterThan(40);
      } else {
        expect(mapped, label).toHaveLength(1);
      }
    }
  });

  it("schedules only providers the reference catalogue actually has", () => {
    for (const kind of CATALOGUED_KINDS) {
      for (const referenceProvider of Object.keys(REFERENCE_PROVIDERS_NOT_YET_CATALOGUED[kind])) {
        expect(REFERENCE_CATALOG.some((reference) => reference.kind === kind && reference.referenceProvider === referenceProvider), `${kind}:${referenceProvider}`).toBe(true);
      }
    }
  });

  it("aliases only a real reference spelling onto a different, existing Acalys provider of the same kind", () => {
    for (const kind of CATALOGUED_KINDS) {
      for (const [referenceProvider, providerKey] of Object.entries(REFERENCE_PROVIDER_ALIASES[kind])) {
        const label = `${kind}:${referenceProvider} -> ${providerKey}`;
        expect(referenceProvider, label).not.toBe(providerKey);
        expect(REFERENCE_CATALOG.some((reference) => reference.kind === kind && reference.referenceProvider === referenceProvider), label).toBe(true);
        expect(providerEntry(providerKey)?.kinds.some((served) => served.kind === kind), label).toBe(true);
      }
    }
  });

  it("explains every provider it has no reference lists for, and keeps no stale explanation", () => {
    const unlisted = MODEL_CATALOG.filter((catalog) => catalog.source === "none");
    for (const catalog of unlisted) {
      if (catalog.source !== "none") continue;
      expect(catalog.reason.length, pairOf(catalog)).toBeGreaterThan(40);
    }
    expect(Object.keys(PROVIDERS_WITHOUT_REFERENCE_LISTS).sort()).toEqual(unlisted.map(pairOf).sort());
  });
});

describe("model catalogue content", () => {
  it("never serves the reference platform's voice names as provider voice ids", () => {
    // Those lists are another platform's presets (`burt`, `jennifer`), not ids a customer's
    // ElevenLabs, PlayHT or Rime account holds. Deepgram's come from Deepgram's documented list;
    // every other provider takes the customer's own voice id.
    for (const catalog of MODEL_CATALOG) {
      if (catalog.source !== "reference" || catalog.voices === null) continue;
      const label = pairOf(catalog);
      if (catalog.providerKey === "deepgram") {
        expect(catalog.voices.acceptsUnlisted, label).toBe(false);
        expect(catalog.voices.values, label).toContain("thalia");
        expect(catalog.voices.values, label).toContain("agustina");
        // First-generation-only names would be refused under the default aura-2.
        expect(catalog.voices.values, label).not.toContain("stella");
        continue;
      }
      expect(catalog.voices, label).toEqual({ values: [], acceptsUnlisted: true });
    }
    const elevenlabs = modelCatalogFor("elevenlabs", "voice");
    expect(elevenlabs?.source === "reference" ? elevenlabs.voices?.values : undefined).not.toContain("burt");
  });

  it("carries every reference model and language value through unchanged, in order", () => {
    // The field-coverage guarantee for lists: nothing the reference platform offers is dropped,
    // reordered or quietly narrowed on the way into Acalys. Voice ids are excluded on purpose,
    // tested above.
    for (const catalog of MODEL_CATALOG) {
      if (catalog.source !== "reference") continue;
      const reference = REFERENCE_CATALOG.find((item) => item.kind === catalog.kind && item.referenceProvider === catalog.referenceProvider)!;
      const label = pairOf(catalog);
      for (const [ours, theirs] of [
        [catalog.models, reference.models],
        [catalog.languages, reference.languages],
      ] as const) {
        if (theirs === null) {
          expect(ours, label).toBeNull();
          continue;
        }
        expect(ours?.values, label).toEqual(theirs.values);
        expect(ours?.acceptsUnlisted, label).toBe(theirs.openEnded);
      }
    }
  });

  it("never lists a value twice", () => {
    for (const reference of REFERENCE_CATALOG) {
      for (const set of [reference.models, reference.languages, reference.voiceIds]) {
        if (!set) continue;
        expect(new Set(set.values).size, `${reference.kind}:${reference.referenceProvider}`).toBe(set.values.length);
      }
    }
  });

  it("never describes a set as empty and closed, which would accept nothing at all", () => {
    for (const reference of REFERENCE_CATALOG) {
      for (const set of [reference.models, reference.languages, reference.voiceIds]) {
        if (!set) continue;
        expect(set.values.length > 0 || set.openEnded, `${reference.kind}:${reference.referenceProvider}`).toBe(true);
      }
    }
  });

  it("was generated from the same reference spec as the published inventory", () => {
    const inventory = readFileSync(new URL("../../../docs/MODEL_LAYER_VAPI_INVENTORY.md", import.meta.url), "utf8");
    expect(REFERENCE_SPEC.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(inventory).toContain(REFERENCE_SPEC.sha256);
  });

  it("serves exactly the data the generator emitted, with no hand edit since", () => {
    // Every other test here compares the catalogue against REFERENCE_CATALOG, so an edit to the
    // generated file itself would pass all of them. The generator records a digest of the data it
    // wrote in both outputs; changing the data without regenerating breaks that agreement.
    const inventory = readFileSync(new URL("../../../docs/MODEL_LAYER_VAPI_INVENTORY.md", import.meta.url), "utf8");
    const digest = createHash("sha256").update(JSON.stringify(REFERENCE_CATALOG)).digest("hex");
    expect(digest).toBe(REFERENCE_SPEC.catalogSha256);
    expect(inventory).toContain(digest);
  });
});

describe("model catalogue against today's defaults", () => {
  it("lists the default model", () => {
    const openai = modelCatalogFor(DEFAULT_MODEL.provider, "model");
    expect(openai?.source).toBe("reference");
    if (openai?.source !== "reference") return;
    expect(openai.models?.acceptsUnlisted).toBe(false);
    expect(openai.models?.values).toContain(DEFAULT_MODEL.model);
  });

  it("lists the default transcriber model and language, not display labels", () => {
    // The default used to be the label `Nova 3`. It is now Deepgram's own id, and it must stay a
    // LISTED value rather than merely an accepted unlisted one: a default that only passes because
    // the list is open would stop passing the day Deepgram's list closes.
    const deepgram = modelCatalogFor(DEFAULT_TRANSCRIBER.provider, "transcriber");
    expect(deepgram?.source).toBe("reference");
    if (deepgram?.source !== "reference") return;
    expect(deepgram.models?.values).toContain(DEFAULT_TRANSCRIBER.model);
    expect(deepgram.languages?.values).toContain(DEFAULT_TRANSCRIBER.language);
  });
});
