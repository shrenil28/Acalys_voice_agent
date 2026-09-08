import { describe, expect, it } from "vitest";
import {
  assertExecutableVoiceProvider,
  ProviderVoiceAdapter,
  splitForSynthesis,
} from "../../src/modules/runtime/adapters/provider-voice-adapter.js";

describe("runtime voice synthesis chunking", () => {
  it("preserves short text and trims transport-only outer whitespace", () => {
    expect(splitForSynthesis("  Hello there.  ")).toEqual(["Hello there."]);
    expect(splitForSynthesis("   ")).toEqual([]);
  });

  it("keeps every provider request bounded without dropping or reordering words", () => {
    const text = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
    const chunks = splitForSynthesis(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 1_800)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });

  it("prefers semantic sentence boundaries near the request limit", () => {
    const first = `${"a".repeat(1_200)}.`;
    const text = `${first} ${"b".repeat(900)}`;
    expect(splitForSynthesis(text)).toEqual([first, "b".repeat(900)]);
  });
});

describe("which voice providers this deployment can actually drive", () => {
  it("accepts exactly the providers with an adapter behind them", () => {
    // The narrowing that makes admission's refusal load-bearing rather than conventional. A
    // provider accepted here without an adapter branch below would synthesize through the
    // wrong engine, or through none.
    for (const provider of ["acalys", "deepgram", "elevenlabs", "openai"]) {
      expect(assertExecutableVoiceProvider(provider)).toBe(provider);
    }
  });

  it("refuses a provider a customer can select but this deployment cannot synthesize", () => {
    // The Assistant schema accepts far more voice providers than have adapters. Cartesia is
    // catalogued, selectable and credential-bearing -- and still not drivable here.
    expect(() => assertExecutableVoiceProvider("cartesia")).toThrow(/no voice adapter/i);
    expect(() => assertExecutableVoiceProvider("rime")).toThrow(/no voice adapter/i);
  });

  it("reads ElevenLabs' key from the organization, never a platform account", () => {
    // ElevenLabs declares no platform account, so there is no Acalys-owned key to fall back
    // to. The adapter asks for `elevenlabs` specifically; asking for anything else would bill
    // the wrong account, which is the whole reason this is a per-provider lookup.
    const asked: string[] = [];
    const adapter = new ProviderVoiceAdapter("elevenlabs", {
      secretForProvider: (providerKey) => { asked.push(providerKey); return "xi-test-key"; },
      managedVoiceModel: "aura-2-thalia-en",
    });

    const iterator = adapter
      .synthesize({ text: "Hello.", voiceId: "voice-1" }, new AbortController().signal)
      [Symbol.asyncIterator]();
    // Starting the stream is enough: the key is read when the engine is constructed, and the
    // request itself would need a network this test must not touch.
    void iterator.next().catch(() => undefined);

    expect(asked).toEqual(["elevenlabs"]);
  });
});
