import type { ProviderKind } from "../provider-catalog/provider-registry.js";
import { DeepgramTranscriberAdapter } from "./adapters/deepgram-transcriber-adapter.js";
import { OpenAIModelAdapter } from "./adapters/openai-model-adapter.js";
import { ProviderVoiceAdapter } from "./adapters/provider-voice-adapter.js";
import type { StreamingModelAdapter, TranscriberAdapter, VoiceAdapter } from "./runtime-adapters.js";

/**
 * What an adapter is built from: a secret lookup, never a record of keys.
 *
 * A function has nothing for `JSON.stringify` to walk into, so no adapter, session or log line
 * can sweep key material up by serializing what it holds.
 */
export type RuntimeAdapterCredentials = {
  readonly secretForProvider: (providerKey: string) => string;
  /** The model the managed `acalys` voice speaks with, on Acalys' own Deepgram account. */
  readonly managedVoiceModel: string;
};

type Builders = {
  readonly model: Readonly<Record<string, (credentials: RuntimeAdapterCredentials, providerKey: string) => StreamingModelAdapter>>;
  readonly transcriber: Readonly<Record<string, (credentials: RuntimeAdapterCredentials, providerKey: string) => TranscriberAdapter>>;
  readonly voice: Readonly<Record<string, (credentials: RuntimeAdapterCredentials, providerKey: string) => VoiceAdapter>>;
};

/**
 * The one place a runtime adapter is chosen, keyed by kind and provider.
 *
 * The keys here are exactly the registry's `executableKinds`, held equal by test: a provider the
 * catalogue marks executable with no builder would admit Calls this worker cannot run, and a
 * builder the registry does not mark executable would never be reached. Adding a provider is one
 * registry entry, one builder line and its adapter file.
 */
export const RUNTIME_ADAPTER_BUILDERS: Builders = {
  model: {
    openai: (credentials, providerKey) => new OpenAIModelAdapter(credentials.secretForProvider(providerKey)),
  },
  transcriber: {
    deepgram: (credentials, providerKey) => new DeepgramTranscriberAdapter(credentials.secretForProvider(providerKey)),
  },
  voice: {
    acalys: (credentials) => new ProviderVoiceAdapter("acalys", credentials),
    deepgram: (credentials) => new ProviderVoiceAdapter("deepgram", credentials),
    elevenlabs: (credentials) => new ProviderVoiceAdapter("elevenlabs", credentials),
    openai: (credentials) => new ProviderVoiceAdapter("openai", credentials),
  },
};

export type RuntimeAdapterKind = keyof Builders & ProviderKind;

/** Thrown when no adapter exists; admission refuses such a Call long before this can run. */
export class RuntimeAdapterUnavailableError extends Error {
  constructor(readonly kind: RuntimeAdapterKind, readonly providerKey: string) {
    super(`This runtime has no ${kind} adapter for ${providerKey}.`);
    this.name = "RuntimeAdapterUnavailableError";
  }
}

function build<K extends RuntimeAdapterKind>(kind: K, providerKey: string, credentials: RuntimeAdapterCredentials) {
  const builders = RUNTIME_ADAPTER_BUILDERS[kind] as Readonly<Record<string, (c: RuntimeAdapterCredentials, p: string) => unknown>>;
  // An own-property lookup, so a provider key such as `constructor` can never reach a prototype method.
  const builder = Object.prototype.hasOwnProperty.call(builders, providerKey) ? builders[providerKey] : undefined;
  if (!builder) throw new RuntimeAdapterUnavailableError(kind, providerKey);
  return builder(credentials, providerKey) as ReturnType<Builders[K][string]>;
}

export function createModelAdapter(providerKey: string, credentials: RuntimeAdapterCredentials): StreamingModelAdapter {
  return build("model", providerKey, credentials);
}

export function createTranscriberAdapter(providerKey: string, credentials: RuntimeAdapterCredentials): TranscriberAdapter {
  return build("transcriber", providerKey, credentials);
}

export function createVoiceAdapter(providerKey: string, credentials: RuntimeAdapterCredentials): VoiceAdapter {
  return build("voice", providerKey, credentials);
}
