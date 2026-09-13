/**
 * Real remote acceptance for AI structured-output extraction.
 *
 * Deliberately NOT part of the test suite. CI must never depend on a paid provider, and a suite
 * that silently skipped when a key was absent would report green for a capability nobody had
 * proven. This is run by hand, against a real endpoint, and prints exactly what it did -- including
 * WHICH provider answered, because "an OpenAI-compatible gateway" and "OpenAI" are different
 * claims and only one of them may be made from a run against the other.
 *
 *   npm run build && npm run structured-output:acceptance
 *
 * Run from the BUILD rather than through tsx: Nest resolves constructor dependencies from the
 * `design:paramtypes` metadata that `emitDecoratorMetadata` writes, and the tsx/esbuild
 * transform drops it silently -- the container then fails to build with an error that reads
 * like a missing provider. The same trap is documented in docs/TESTING.md for the test runner.
 *
 * What it exercises: the real executor, the real prompt construction, the real provider request,
 * the real JSON parsing and the real schema validation, against a real remote model. The
 * post-call CONTEXT is synthetic -- a fixed conversation rather than one read from a stored Call
 * -- so the script needs no database fixtures and leaves nothing behind. The durable pipeline
 * around it (scheduling, claiming, persistence, compliance, the artifact) is proven separately
 * by the integration suite, which runs it all for real against PostgreSQL.
 */
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module.js";
import { env } from "../config/env.js";
import type { PostCallAnalysisContextService } from "../modules/post-call/post-call-analysis-context.service.js";
import { StructuredOutputExecutor } from "../modules/structured-outputs/structured-output-executor.js";
import type { StructuredOutputDefinition } from "../modules/structured-outputs/structured-output.schemas.js";

const CONVERSATION: Array<{ role: "user" | "assistant"; content: string }> = [
  { role: "assistant", content: "Thanks for calling Northside Dental, how can I help?" },
  { role: "user", content: "Hi, I'd like to book a cleaning for next Tuesday morning if you have anything." },
  { role: "assistant", content: "We have Tuesday the 16th at 9:30am. Shall I put you in for that?" },
  { role: "user", content: "Yes please, that works. My name is Dana Whitfield." },
  { role: "assistant", content: "Booked, Dana. Tuesday the 16th at 9:30am. See you then." },
];

const DEFINITION: StructuredOutputDefinition = {
  name: "appointment_outcome",
  description: "What the caller arranged, if anything",
  type: "ai",
  schema: {
    type: "object",
    properties: {
      booked: { type: "boolean", description: "true only if an appointment was actually confirmed" },
      day: { type: "string", description: "The day that was agreed, exactly as said. Null if none." },
      callerName: { type: "string", description: "The caller's name if they gave one." },
    },
    required: ["booked"],
  },
  regex: null,
  /**
   * A model the endpoint actually serves, named explicitly.
   *
   * `STRUCTURED_OUTPUT_ACCEPTANCE_MODEL` overrides it, because which models a gateway offers is
   * a property of that gateway rather than of this feature -- and the default here would be
   * wrong the day the gateway's catalogue changes.
   */
  model: { provider: "openai", model: process.env.STRUCTURED_OUTPUT_ACCEPTANCE_MODEL ?? "free/gpt-5.6-luna" },
  compliancePlan: {},
  conditions: [],
};

async function main(): Promise<void> {
  const config = env();
  if (config.STRUCTURED_OUTPUT_MODEL_EXECUTION !== "openai") {
    throw new Error(
      "Set STRUCTURED_OUTPUT_MODEL_EXECUTION=openai. This script exists to prove a REAL provider runs an extraction; "
      + "the deterministic executor would prove nothing.",
    );
  }

  const context = await NestFactory.createApplicationContext(AppModule, { logger: ["error", "warn"] });
  const executor = context.get(StructuredOutputExecutor);

  // A synthetic post-call context: the same shape the worker builds from a real Call, so the
  // executor, prompt, provider call, parsing and schema validation are all the production ones.
  const analysisContext = {
    orgId: "org_acceptance",
    callId: "call_acceptance",
    transcript: CONVERSATION.map((turn) => `${turn.role === "user" ? "User" : "AI"}: ${turn.content}`).join("\n"),
    messages: CONVERSATION.map((turn, index) => ({
      role: turn.role, content: turn.content, speaker: turn.role === "user" ? "User" : "AI", msFromStart: index * 1000,
    })),
    messageCount: CONVERSATION.length,
    endedReason: "customer-ended-call",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    endedAt: new Date().toISOString(),
    durationSeconds: 60,
    systemPrompt: "You are a dental receptionist.",
    finalActiveMember: { source: "standalone_assistant", memberName: null, assistantVersionId: null, snapshot: {} as never },
    snapshot: {} as never,
    variableValues: {},
    squadId: null,
  } as Awaited<ReturnType<PostCallAnalysisContextService["build"]>>;

  const started = Date.now();
  const outcome = await executor.execute(DEFINITION, analysisContext);
  const elapsedMs = Date.now() - started;

  const base = new URL(config.OPENAI_BASE_URL);
  const direct = base.host === "api.openai.com";

  console.log("");
  console.log(outcome.kind === "succeeded" ? "REAL REMOTE MODEL EXECUTION PASS" : "REAL REMOTE MODEL EXECUTION FAIL");
  console.log("");
  console.log(`PROVIDER:        ${direct ? "OpenAI (direct)" : "OpenAI-compatible third-party gateway"}`);
  console.log(`ENDPOINT HOST:   ${base.host}`);
  console.log(`DIRECT OPENAI:   ${direct ? "TESTED" : "NOT TESTED"}`);
  if (outcome.kind === "succeeded") {
    console.log(`MODEL:           ${outcome.model ?? "(not reported by provider)"}`);
    console.log(`LATENCY:         ${elapsedMs} ms`);
    console.log(`PROMPT TOKENS:   ${outcome.usage?.promptTokens ?? 0}`);
    console.log(`OUTPUT TOKENS:   ${outcome.usage?.completionTokens ?? 0}`);
    console.log("EXTRACTED (schema-validated by Acalys, not by the provider's claim):");
    console.log(JSON.stringify(outcome.value, null, 2));
  } else if (outcome.kind === "failed") {
    console.log(`FAILURE CODE:    ${outcome.failure.code}`);
    console.log(`OWNER:           ${outcome.failure.owner}`);
    console.log(`DETAIL:          ${outcome.detail ?? "(none)"}`);
  } else {
    console.log("SKIPPED by conditions, which means this script's fixture is wrong.");
  }
  console.log("");

  // Nothing is persisted: this proves the provider path, and leaving rows behind in somebody's
  // database would be a side effect nobody asked for.
  await context.close();
  if (outcome.kind !== "succeeded") process.exitCode = 1;
}

await main();
