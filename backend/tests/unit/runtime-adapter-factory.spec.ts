import { describe, expect, it } from "vitest";
import { PROVIDER_REGISTRY } from "../../src/modules/provider-catalog/provider-registry.js";
import {
  createModelAdapter,
  createTranscriberAdapter,
  createVoiceAdapter,
  RUNTIME_ADAPTER_BUILDERS,
  RuntimeAdapterUnavailableError,
} from "../../src/modules/runtime/runtime-adapter-factory.js";
import { OpenAIModelAdapter } from "../../src/modules/runtime/adapters/openai-model-adapter.js";
import { DeepgramTranscriberAdapter } from "../../src/modules/runtime/adapters/deepgram-transcriber-adapter.js";
import { ProviderVoiceAdapter } from "../../src/modules/runtime/adapters/provider-voice-adapter.js";

const credentials = { secretForProvider: (providerKey: string) => `key-for-${providerKey}`, managedVoiceModel: "aura-2-orion-en" };

describe("runtime adapter factory", () => {
  it("has a builder for exactly the pairs the registry marks executable", () => {
    // The catalogue advertises and admission accepts `executableKinds`; this is the list of what
    // the worker can actually build. The two must be the same set, in both directions.
    const executable = PROVIDER_REGISTRY
      .flatMap((entry) => entry.executableKinds
        .filter((kind) => kind === "model" || kind === "transcriber" || kind === "voice")
        .map((kind) => `${entry.providerKey}:${kind}`))
      .sort();
    const built = (["model", "transcriber", "voice"] as const)
      .flatMap((kind) => Object.keys(RUNTIME_ADAPTER_BUILDERS[kind]).map((providerKey) => `${providerKey}:${kind}`))
      .sort();
    expect(built).toEqual(executable);
  });

  it("builds each kind's adapter for its provider", () => {
    expect(createModelAdapter("openai", credentials)).toBeInstanceOf(OpenAIModelAdapter);
    expect(createTranscriberAdapter("deepgram", credentials)).toBeInstanceOf(DeepgramTranscriberAdapter);
    for (const provider of ["acalys", "deepgram", "elevenlabs", "openai"]) {
      expect(createVoiceAdapter(provider, credentials), provider).toBeInstanceOf(ProviderVoiceAdapter);
    }
  });

  it("refuses a provider it has no adapter for, instead of building another provider's", () => {
    // The worker used to build the OpenAI adapter whatever the Assistant's model provider was.
    expect(() => createModelAdapter("anthropic", credentials)).toThrow(RuntimeAdapterUnavailableError);
    expect(() => createTranscriberAdapter("assembly-ai", credentials)).toThrow(/no transcriber adapter for assembly-ai/);
    expect(() => createVoiceAdapter("cartesia", credentials)).toThrow(/no voice adapter for cartesia/);
  });

  it("never resolves a provider key to an inherited property", () => {
    expect(() => createModelAdapter("constructor", credentials)).toThrow(RuntimeAdapterUnavailableError);
    expect(() => createVoiceAdapter("__proto__", credentials)).toThrow(RuntimeAdapterUnavailableError);
  });

  it("asks for the secret of the provider being built, and no other", () => {
    const asked: string[] = [];
    createModelAdapter("openai", { ...credentials, secretForProvider: (key) => { asked.push(key); return "k"; } });
    createTranscriberAdapter("deepgram", { ...credentials, secretForProvider: (key) => { asked.push(key); return "k"; } });
    expect(asked).toEqual(["openai", "deepgram"]);
  });
});
