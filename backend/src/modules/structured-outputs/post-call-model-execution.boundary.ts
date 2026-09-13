import { Injectable } from "@nestjs/common";
import { env } from "../../config/env.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { RuntimeProviderSecretsService } from "../runtime/runtime-provider-secrets.service.js";
import { ProviderAccountResolverService } from "../credentials/provider-account-resolver.service.js";
import { Database } from "../../common/db/database.js";
import {
  classifyProviderFailure,
  failure,
  type StructuredOutputFailureDefinition,
} from "./structured-output-failures.js";
import type { ExtractionPromptMessage } from "./structured-output-prompt.js";

/**
 * The boundary between post-call analysis and an actual model provider.
 *
 * Everything analysis needs from a provider goes through this interface, so:
 *
 *   - the executor holds no provider-specific code, and a second analysis feature (Evals,
 *     Scorecards) reuses the same boundary rather than writing its own client;
 *   - CI can substitute a deterministic implementation at ONE seam, without mocking the
 *     Structured Output service itself -- the thing under test stays real;
 *   - every provider failure is classified in one place, from structured signals.
 *
 * It is deliberately NOT the runtime's `ModelAdapter`. That interface streams a live
 * conversation with tools and barge-in; this one sends a bounded prompt after a call has ended
 * and wants token counts back. Forcing one interface to be both would make the live path carry
 * offline concerns.
 */

export type ModelExecutionRequest = {
  readonly provider: string;
  /** Absent means "this deployment's default model for that provider". */
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly messages: readonly ExtractionPromptMessage[];
  /** The schema the reply must satisfy, used for provider-native structured output. */
  readonly schema: Record<string, unknown>;
  readonly schemaName: string;
};

export type ModelExecutionUsage = {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens?: number;
};

export type ModelExecutionResult = {
  /** The raw text the model returned. Parsed and validated by the caller, never trusted here. */
  readonly text: string;
  /** The model that ACTUALLY ran, which is what the run records and the API reports. */
  readonly model: string;
  readonly usage: ModelExecutionUsage;
};

/** A provider failure, already classified. Carries no provider response body. */
export class ModelExecutionError extends Error {
  constructor(readonly failure: StructuredOutputFailureDefinition, message?: string) {
    super(message ?? failure.description);
    this.name = "ModelExecutionError";
  }
}

export interface PostCallModelExecutionBoundary {
  /** Whether this deployment can execute a provider at all. Decided before anything is charged. */
  supports(provider: string): boolean;
  /** The model used when a definition names only a provider. Null when the provider is unusable. */
  defaultModel(provider: string): string | null;
  execute(orgId: string, request: ModelExecutionRequest, signal: AbortSignal): Promise<ModelExecutionResult>;
}

export const POST_CALL_MODEL_EXECUTION = Symbol("POST_CALL_MODEL_EXECUTION");

/**
 * The providers this deployment can drive for extraction, and with which model by default.
 *
 * Only `openai` is here, and that is an honest statement of what the deployment can execute
 * rather than a limitation of this module: the provider registry records `openai` as the one
 * provider with an executable `model` kind. Listing the others would mean accepting a
 * configuration the worker then could not run -- exactly what `unsupported_model` exists to
 * refuse loudly instead.
 *
 * When Anthropic or Google become executable, they are added HERE and nothing else changes.
 */
const EXECUTABLE_PROVIDERS: Record<string, { defaultModel: string; platformAccount: "openai" }> = {
  openai: {
    defaultModel: "gpt-4.1-mini",
    platformAccount: "openai",
  },
};

/**
 * Where an OpenAI-compatible request goes.
 *
 * Deployment configuration rather than a constant: the same code drives OpenAI, Azure OpenAI
 * and any OpenAI-compatible gateway, and a deployment without a direct OpenAI account can still
 * run real extractions. The run record always reports the model the provider said it ran, so
 * pointing this elsewhere never makes the API claim something untrue.
 */
function baseUrlFor(provider: string): string {
  return provider === "openai" ? env().OPENAI_BASE_URL.replace(/\/$/, "") : "";
}

/**
 * The Acalys managed default extraction model.
 *
 * The reference platform documents GPT-4.1 as its default when `model` is omitted. Acalys
 * states its own, because a literal copied from another platform's docs becomes a lie the day
 * either of us changes it -- and because the run record always reports the model that actually
 * executed, a customer is never told something untrue about their own extraction.
 */
export const MANAGED_DEFAULT_PROVIDER = "openai";

@Injectable()
export class OpenAiCompatibleModelExecution implements PostCallModelExecutionBoundary {
  constructor(
    private readonly database: Database,
    private readonly accounts: ProviderAccountResolverService,
    private readonly secrets: RuntimeProviderSecretsService,
  ) {}

  supports(provider: string): boolean {
    return provider in EXECUTABLE_PROVIDERS;
  }

  defaultModel(provider: string): string | null {
    return EXECUTABLE_PROVIDERS[provider]?.defaultModel ?? null;
  }

  async execute(orgId: string, request: ModelExecutionRequest, signal: AbortSignal): Promise<ModelExecutionResult> {
    const entry = EXECUTABLE_PROVIDERS[request.provider];
    if (!entry) throw new ModelExecutionError(failure("unsupported_model"));

    const apiKey = await this.resolveKey(orgId, request.provider);
    const model = request.model ?? entry.defaultModel;
    const config = env();

    let response: Response;
    try {
      response = await fetch(`${baseUrlFor(request.provider)}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.maxTokens === undefined ? {} : { max_completion_tokens: request.maxTokens }),
          messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
          /**
           * Provider-native structured output, and NOT the only validator.
           *
           * It raises the odds of a usable first answer, which saves a repair round trip. The
           * value is still parsed and validated against the schema independently before it is
           * stored, because "the provider said it enforced this" is not evidence.
           */
          response_format: {
            type: "json_schema",
            json_schema: { name: safeSchemaName(request.schemaName), schema: request.schema, strict: false },
          },
        }),
        signal,
      });
    } catch (error) {
      const transportCode = (error as { code?: string; name?: string }).code
        ?? (error as { name?: string }).name;
      throw new ModelExecutionError(classifyProviderFailure({
        transportCode,
        aborted: signal.aborted,
      }));
    }

    if (!response.ok) {
      // The status, never the body. A provider's error body can quote the prompt back, and the
      // prompt contains the conversation.
      throw new ModelExecutionError(classifyProviderFailure({ status: response.status }));
    }

    let payload: OpenAiChatCompletion;
    try {
      const raw = await response.text();
      if (raw.length > config.STRUCTURED_OUTPUT_MAX_RESPONSE_BYTES) {
        throw new ModelExecutionError(failure("result_too_large"));
      }
      payload = JSON.parse(raw) as OpenAiChatCompletion;
    } catch (error) {
      if (error instanceof ModelExecutionError) throw error;
      throw new ModelExecutionError(failure("invalid_model_response"));
    }

    const text = payload.choices?.[0]?.message?.content;
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new ModelExecutionError(failure("invalid_model_response"));
    }

    return {
      text,
      // What the provider says it ran, falling back to what was asked for. Never a guess.
      model: typeof payload.model === "string" && payload.model.length > 0 ? payload.model : model,
      usage: {
        promptTokens: nonNegative(payload.usage?.prompt_tokens),
        completionTokens: nonNegative(payload.usage?.completion_tokens),
        ...(payload.usage?.prompt_tokens_details?.cached_tokens !== undefined
          ? { cachedPromptTokens: nonNegative(payload.usage.prompt_tokens_details.cached_tokens) }
          : {}),
      },
    };
  }

  /**
   * The account this extraction authenticates with: the organization's own, or the platform's.
   *
   * Resolved through the SAME services a Call uses, rather than reading a key here, so an
   * organization that brought its own provider credential has its own account billed for
   * analysis exactly as it is for the call itself.
   */
  private async resolveKey(orgId: string, provider: string): Promise<string> {
    const config = env();
    try {
      const resolution = await this.database.db.transaction((tx) => this.accounts.resolveTx(tx, orgId));
      const secrets = await this.secrets.resolve(orgId, resolution.accounts, {
        openai: config.OPENAI_API_KEY,
        deepgram: config.DEEPGRAM_API_KEY,
      });
      return secrets.forProvider(provider);
    } catch (error) {
      // Any failure to establish an account is the customer-facing "no usable account" case.
      // The cause is deliberately dropped: it can quote credential material.
      throw new ModelExecutionError(
        failure("credential_unavailable"),
        sanitizeDiagnosticMessage(error, { fallback: "No usable provider account.", limit: 200 }),
      );
    }
  }
}

type OpenAiChatCompletion = {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
};

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/** OpenAI requires a name matching `^[a-zA-Z0-9_-]+$`; a customer's output name is freer. */
function safeSchemaName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
  return normalized.length > 0 ? normalized : "structured_output";
}

/**
 * A deterministic provider, for development and for CI.
 *
 * NOT a mock of the Structured Output service: everything under test -- conditions, prompt
 * construction, JSON parsing, schema validation, persistence, compliance, retries -- runs for
 * real, and only the network call at the edge is replaced. That is the difference between a
 * test that proves the pipeline works and one that proves a stub returns what it was told to.
 *
 * It answers from the SCHEMA, so the value it produces satisfies whatever the test defined,
 * and it honours instructions embedded in the prompt by the test fixture (`__acalys_test`)
 * so a suite can ask for a timeout, a rate limit, malformed JSON or a schema mismatch without
 * a network.
 *
 * Refused in production by the worker's own configuration check, so it can never silently
 * become the thing that answers a customer's extraction.
 */
@Injectable()
export class DeterministicModelExecution implements PostCallModelExecutionBoundary {
  /**
   * The SAME executable provider set the real boundary has.
   *
   * Answering "yes" to everything would have been easier and would have made the test suite
   * lie: a definition naming a provider this deployment cannot drive must be refused, and a
   * double that accepted it would have proven the refusal works while it did not. A test
   * double may replace the network; it must not replace a rule.
   */
  supports(provider: string): boolean {
    return provider in EXECUTABLE_PROVIDERS;
  }

  defaultModel(provider: string): string | null {
    return provider in EXECUTABLE_PROVIDERS ? "acalys-deterministic-v1" : null;
  }

  async execute(_orgId: string, request: ModelExecutionRequest, signal: AbortSignal): Promise<ModelExecutionResult> {
    if (signal.aborted) throw new ModelExecutionError(failure("provider_timeout"));
    const prompt = request.messages.map((message) => message.content).join("\n");
    const directive = /__acalys_test:([a-z_0-9]+)__/.exec(prompt)?.[1];

    switch (directive) {
      case "timeout": throw new ModelExecutionError(failure("provider_timeout"));
      case "rate_limited": throw new ModelExecutionError(failure("provider_rate_limited"));
      case "server_error": throw new ModelExecutionError(failure("provider_5xx"));
      case "credential": throw new ModelExecutionError(failure("credential_unavailable"));
      case "invalid_json": return this.reply("{not json at all", request);
      case "schema_mismatch": return this.reply(JSON.stringify({ unexpected: "shape" }), request);
      case "empty": return this.reply("", request);
      default: break;
    }

    return this.reply(JSON.stringify(valueForSchema(request.schema, prompt)), request);
  }

  private reply(text: string, request: ModelExecutionRequest): ModelExecutionResult {
    return {
      text,
      model: request.model ?? this.defaultModel(request.provider) ?? "acalys-deterministic-v1",
      // Proportional to the prompt, so token accounting is exercised with plausible numbers
      // rather than a constant that would hide an accumulation bug.
      usage: {
        promptTokens: Math.max(1, Math.ceil(request.messages.reduce((total, m) => total + m.content.length, 0) / 4)),
        completionTokens: Math.max(1, Math.ceil(text.length / 4)),
      },
    };
  }
}

/**
 * A schema-satisfying value, derived from the schema and the prompt.
 *
 * Deterministic and content-aware enough to be useful: a boolean answers whether the prompt
 * contains the word "yes", so an end-to-end test can drive a real conversation to a real
 * extracted value without a model.
 */
function valueForSchema(schema: Record<string, unknown>, prompt: string): unknown {
  const type = typeof schema.type === "string" ? schema.type : "string";
  switch (type) {
    case "boolean":
      return /\byes\b|\bbooked\b|\bconfirmed\b/i.test(prompt);
    case "number":
    case "integer": {
      const match = /\b(\d{1,6})\b/.exec(prompt);
      return match ? Number(match[1]) : 0;
    }
    case "array": {
      const items = (schema.items ?? { type: "string" }) as Record<string, unknown>;
      return [valueForSchema(items, prompt)];
    }
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const value: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(properties)) value[name] = valueForSchema(child, prompt);
      return value;
    }
    default: {
      const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
      if (enumValues && enumValues.length > 0) return enumValues[0];
      // The first quoted phrase in the conversation, which makes a string extraction assertable.
      const quoted = /"([^"]{1,80})"/.exec(prompt);
      return quoted?.[1] ?? "acalys-deterministic";
    }
  }
}
