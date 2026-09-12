import { Inject, Injectable, Logger } from "@nestjs/common";
import { env } from "../../config/env.js";
import { SafeRegex, RegexCompileError } from "../../common/regex/safe-regex.js";
import type { PostCallAnalysisContext } from "../post-call/post-call-analysis-context.service.js";
import { ProviderQuotaService } from "../usage/provider-quota.service.js";
import { ApiError } from "../../common/errors/api-error.js";
import {
  MANAGED_DEFAULT_PROVIDER,
  ModelExecutionError,
  POST_CALL_MODEL_EXECUTION,
  type ModelExecutionUsage,
  type PostCallModelExecutionBoundary,
} from "./post-call-model-execution.boundary.js";
import {
  compileStructuredOutputValidator,
  findUnsafeResultKey,
  SCHEMA_BOUNDS,
  validateExtractedValue,
} from "./structured-output-schema.js";
import {
  evaluateConditions,
  type ConditionFacts,
} from "./structured-output-conditions.js";
import {
  buildExtractionMessages,
  buildExtractionVariables,
  promptSize,
  PROMPT_BOUNDS,
} from "./structured-output-prompt.js";
import {
  failure,
  type StructuredOutputFailureDefinition,
} from "./structured-output-failures.js";
import type { StructuredOutputCondition, StructuredOutputDefinition } from "./structured-output.schemas.js";

/**
 * Running one structured output against one call.
 *
 * The single execution path. An automatic post-call run, a manual rerun, a preview and (later)
 * a Simulation all call `execute` with the same definition shape and a context object -- so
 * there is no surface where preview and production can behave differently, which is the bug
 * this design exists to make impossible.
 *
 * Everything here is pure with respect to storage: it decides an OUTCOME and returns it. What
 * gets persisted, and whether compliance permits persisting it, is the caller's decision.
 */

export type ExtractionOutcome =
  | {
    readonly kind: "succeeded";
    /** The validated value. `null` is a real answer: the conversation did not establish it. */
    readonly value: unknown;
    readonly provider?: string;
    readonly model?: string;
    readonly usage?: ModelExecutionUsage;
    readonly contextTruncated: boolean;
  }
  | {
    readonly kind: "skipped";
    readonly unmetCondition: StructuredOutputCondition;
  }
  | {
    readonly kind: "failed";
    readonly failure: StructuredOutputFailureDefinition;
    /** Bounded, structural, and never quotes conversation content or provider bodies. */
    readonly detail?: string;
    /** Usage that was genuinely incurred before the failure, so it is still accounted. */
    readonly usage?: ModelExecutionUsage;
    readonly provider?: string;
    readonly model?: string;
  };

@Injectable()
export class StructuredOutputExecutor {
  private readonly logger = new Logger("StructuredOutputExecutor");

  constructor(
    @Inject(POST_CALL_MODEL_EXECUTION) private readonly models: PostCallModelExecutionBoundary,
    private readonly quotas: ProviderQuotaService,
  ) {}

  /**
   * Decide whether this output runs for this call, and if so, what it extracts.
   *
   * Conditions are evaluated FIRST and for both types, so a skipped output costs nothing: no
   * provider request, no tokens, no quota consumption.
   */
  async execute(
    definition: StructuredOutputDefinition,
    context: PostCallAnalysisContext,
  ): Promise<ExtractionOutcome> {
    const facts: ConditionFacts = {
      messageCount: context.messageCount,
      durationSeconds: context.durationSeconds,
      endedReason: context.endedReason,
    };
    const gate = evaluateConditions(definition.conditions, facts);
    if (!gate.run) return { kind: "skipped", unmetCondition: gate.unmetCondition };

    return definition.type === "regex"
      ? this.executeRegex(definition, context)
      : this.executeAi(definition, context);
  }

  /**
   * Regex extraction. No model, no cost, no network.
   *
   * The pattern was already proven compilable when the definition was saved; it is compiled
   * again here because a definition can outlive the code that validated it, and a worker that
   * assumed otherwise would throw an unclassified error instead of a stated one.
   */
  private executeRegex(
    definition: StructuredOutputDefinition,
    context: PostCallAnalysisContext,
  ): ExtractionOutcome {
    if (!definition.regex) return { kind: "failed", failure: failure("definition_invalid") };

    let compiled: SafeRegex;
    try {
      compiled = SafeRegex.compile(definition.regex);
    } catch (error) {
      return {
        kind: "failed",
        failure: failure(error instanceof RegexCompileError ? "definition_invalid" : "regex_execution_failed"),
        detail: error instanceof RegexCompileError ? error.reason : undefined,
      };
    }

    /**
     * Production extraction reads the Call's own transcript.
     *
     * Simulation evaluation uses a different canonical transcript, which this executor
     * deliberately does not know about: a Simulation supplies its own context object, and the
     * builder of that context decides what `transcript` means. That is what keeps one executor
     * correct for both without a mode flag.
     */
    const transcript = context.transcript;
    const type = typeof definition.schema.type === "string" ? definition.schema.type : "string";

    try {
      const value = this.regexValue(compiled, transcript, type);
      if (value === undefined) {
        return { kind: "failed", failure: failure("definition_invalid"), detail: "unsupported_regex_result_type" };
      }
      return this.validated(definition, value, { contextTruncated: false });
    } catch {
      return { kind: "failed", failure: failure("regex_execution_failed") };
    }
  }

  /**
   * The documented regex result semantics, by schema type.
   *
   * boolean  whether it matched
   * string   the first match, or its first capture group when the pattern has one
   * number   the first match parsed as a number
   * array    every match
   *
   * A capture group taking precedence for `string` is the documented behaviour and the useful
   * one: `ORD-(\d+)` is written to extract the digits, not the prefix.
   */
  private regexValue(compiled: SafeRegex, transcript: string, type: string): unknown {
    switch (type) {
      case "boolean":
        return compiled.test(transcript);
      case "string": {
        const match = compiled.firstMatch(transcript);
        if (!match) return null;
        const group = match.groups.find((value) => value !== undefined);
        return group ?? match.match;
      }
      case "number":
      case "integer": {
        const match = compiled.firstMatch(transcript);
        if (!match) return null;
        const group = match.groups.find((value) => value !== undefined);
        const parsed = Number((group ?? match.match).trim());
        if (!Number.isFinite(parsed)) return null;
        // An integer schema gets an integer or nothing: silently truncating 4.7 to 4 would be
        // inventing a value the transcript does not contain.
        if (type === "integer" && !Number.isInteger(parsed)) return null;
        return parsed;
      }
      case "array": {
        const matches = compiled.allMatches(transcript);
        return matches.map((match) => {
          const group = match.groups.find((value) => value !== undefined);
          return group ?? match.match;
        });
      }
      default:
        // Object and anything else has no defined regex meaning. Refused at save time; this is
        // the backstop for a definition that predates that rule.
        return undefined;
    }
  }

  /** AI extraction: prompt, provider, parse, validate. */
  private async executeAi(
    definition: StructuredOutputDefinition,
    context: PostCallAnalysisContext,
  ): Promise<ExtractionOutcome> {
    const provider = definition.model?.provider ?? MANAGED_DEFAULT_PROVIDER;
    if (!this.models.supports(provider)) {
      /**
       * Refused by name, never remapped.
       *
       * Silently running an Anthropic-configured extraction on OpenAI would produce a result
       * the customer believes came from the model they chose, and the run record would have to
       * either lie about it or contradict the configuration.
       */
      // The provider is reported, so the run record says which one was refused rather than
      // leaving an operator to guess from the definition.
      return { kind: "failed", failure: failure("unsupported_model"), detail: provider, provider };
    }

    const model = definition.model?.model ?? this.models.defaultModel(provider) ?? undefined;

    /**
     * Quota BEFORE the request, never after.
     *
     * Recording usage and refusing the next one lets a single extraction overshoot by whatever
     * it consumes, which for a long conversation is exactly the case a limit exists to prevent.
     */
    try {
      await this.quotas.assertWithinQuota(context.orgId, provider);
    } catch (error) {
      if (error instanceof ApiError && error.code === "ORGANIZATION_QUOTA_EXHAUSTED") {
        return { kind: "failed", failure: failure("quota_exhausted") };
      }
      throw error;
    }

    let variables;
    let messages;
    try {
      variables = buildExtractionVariables({
        definition,
        transcript: context.transcript,
        messages: context.messages,
        endedReason: context.endedReason,
        durationSeconds: context.durationSeconds,
        startedAt: context.startedAt,
        endedAt: context.endedAt,
        systemPrompt: context.systemPrompt,
        variableValues: context.variableValues,
      });
      messages = buildExtractionMessages(definition, variables, definition.model);
    } catch {
      return { kind: "failed", failure: failure("template_error") };
    }

    const contextTruncated = variables.transcript.includes("[truncated:")
      || variables.messages.includes("[truncated:");

    if (promptSize(messages) > PROMPT_BOUNDS.maxTotalPromptChars) {
      /**
       * Refused rather than trimmed further.
       *
       * Cutting more of the conversation to make a request fit produces an extraction that
       * silently answers about part of a call. A stated failure is worse to look at and better
       * to act on.
       */
      return { kind: "failed", failure: failure("context_too_large") };
    }

    const config = env();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.STRUCTURED_OUTPUT_REQUEST_TIMEOUT_MS);

    let usage: ModelExecutionUsage | undefined;
    let executedModel = model;
    try {
      const validator = compileStructuredOutputValidator(definition.schema);
      let attempt = 0;
      let repairNote: string | undefined;

      /**
       * At most one semantic repair.
       *
       * This is Acalys-internal behaviour and is documented as such: the reference platform
       * publishes nothing about repairing invalid model output. One retry is where the value
       * is -- a model that returned prose instead of JSON usually complies when told so -- and
       * a second adds cost without adding much success. It is separate from TRANSPORT retry,
       * which the worker owns through the run's attempt budget, so a rate limit and a malformed
       * reply can never multiply into an unbounded loop.
       */
      const maxAttempts = 2;
      while (attempt < maxAttempts) {
        attempt += 1;
        const outgoing = repairNote
          ? [...messages, { role: "user" as const, content: repairNote }]
          : messages;

        const response = await this.models.execute(context.orgId, {
          provider,
          ...(model === undefined ? {} : { model }),
          ...(definition.model?.temperature === undefined ? {} : { temperature: definition.model.temperature }),
          ...(definition.model?.maxTokens === undefined ? {} : { maxTokens: definition.model.maxTokens }),
          messages: outgoing,
          schema: definition.schema,
          schemaName: definition.name,
        }, controller.signal);

        executedModel = response.model;
        usage = accumulate(usage, response.usage);

        const parsed = parseModelJson(response.text);
        if (!parsed.ok) {
          if (attempt < maxAttempts) {
            repairNote = "Your previous reply was not valid JSON. Reply with the JSON value only — no prose, no code fences.";
            continue;
          }
          return { kind: "failed", failure: failure("invalid_json"), usage, provider, model: executedModel };
        }

        const validation = validateExtractedValue(validator, parsed.value);
        if (!validation.valid) {
          if (attempt < maxAttempts) {
            repairNote = `Your previous reply did not satisfy the schema (${validation.reason}). Reply with a corrected JSON value only.`;
            continue;
          }
          return {
            kind: "failed",
            failure: failure("schema_validation_failed"),
            detail: validation.reason,
            usage,
            provider,
            model: executedModel,
          };
        }

        const checked = this.validated(definition, parsed.value, {
          contextTruncated,
          provider,
          model: executedModel,
          usage,
        });
        return checked;
      }

      return { kind: "failed", failure: failure("extraction_failed"), usage, provider, model: executedModel };
    } catch (error) {
      if (error instanceof ModelExecutionError) {
        return { kind: "failed", failure: error.failure, usage, provider, model: executedModel };
      }
      // Unrecognised, and therefore Acalys' problem rather than the customer's. Logged with no
      // conversation content and no provider text.
      this.logger.error({
        event: "structured_output_extraction_unclassified",
        component: "structured_output_executor",
        orgId: context.orgId,
        callId: context.callId,
        provider,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { kind: "failed", failure: failure("extraction_failed"), usage, provider, model: executedModel };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * The last checks before a value is allowed to become a result.
   *
   * Applied to regex and AI alike: both produce a value from untrusted input, and a regex over
   * a hostile transcript can produce a megabyte of matches just as a model can.
   */
  private validated(
    definition: StructuredOutputDefinition,
    value: unknown,
    extra: {
      contextTruncated: boolean;
      provider?: string;
      model?: string;
      usage?: ModelExecutionUsage;
    },
  ): ExtractionOutcome {
    const unsafeKey = findUnsafeResultKey(value);
    if (unsafeKey) {
      return { kind: "failed", failure: failure("unsafe_result"), detail: unsafeKey, ...providerFields(extra) };
    }

    const serialized = JSON.stringify(value ?? null);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > SCHEMA_BOUNDS.maxResultBytes) {
      return { kind: "failed", failure: failure("result_too_large"), ...providerFields(extra) };
    }

    /**
     * Regex results are schema-validated too.
     *
     * The regex path constructs a value rather than receiving one, so it is tempting to trust
     * it -- but the schema can carry `pattern`, `enum`, `minLength` and the rest, and a customer
     * who wrote those meant them.
     */
    if (definition.type === "regex" && value !== null) {
      const validation = validateExtractedValue(compileStructuredOutputValidator(definition.schema), value);
      if (!validation.valid) {
        return {
          kind: "failed",
          failure: failure("schema_validation_failed"),
          detail: validation.reason,
          ...providerFields(extra),
        };
      }
    }

    return {
      kind: "succeeded",
      value,
      contextTruncated: extra.contextTruncated,
      ...(extra.provider ? { provider: extra.provider } : {}),
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.usage ? { usage: extra.usage } : {}),
    };
  }
}

function providerFields(extra: { provider?: string; model?: string; usage?: ModelExecutionUsage }) {
  return {
    ...(extra.provider ? { provider: extra.provider } : {}),
    ...(extra.model ? { model: extra.model } : {}),
    ...(extra.usage ? { usage: extra.usage } : {}),
  };
}

function accumulate(current: ModelExecutionUsage | undefined, next: ModelExecutionUsage): ModelExecutionUsage {
  if (!current) return next;
  return {
    promptTokens: current.promptTokens + next.promptTokens,
    completionTokens: current.completionTokens + next.completionTokens,
    ...(current.cachedPromptTokens !== undefined || next.cachedPromptTokens !== undefined
      ? { cachedPromptTokens: (current.cachedPromptTokens ?? 0) + (next.cachedPromptTokens ?? 0) }
      : {}),
  };
}

/**
 * Parse what a model returned as JSON.
 *
 * Models wrap JSON in code fences and preamble even when told not to, and a fenced but
 * otherwise perfect answer is not worth failing an extraction over. The extraction is still
 * strict about the RESULT: whatever is recovered is validated against the schema before it can
 * be stored.
 */
function parseModelJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidates = [text.trim(), stripFence(text), firstJsonSpan(text)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      continue;
    }
  }
  return { ok: false };
}

function stripFence(text: string): string | null {
  const match = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  return match?.[1]?.trim() ?? null;
}

/** The first balanced JSON object or array, for a reply with prose around it. */
function firstJsonSpan(text: string): string | null {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === open) depth += 1;
    else if (character === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}
