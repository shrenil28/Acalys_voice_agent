/**
 * Ends a Call the way the runtime would, for the browser acceptance suite only.
 *
 * WHY THIS EXISTS
 *
 * A web Call ends when its media session ends: the runtime worker observes the room close and
 * transitions the Call. There is no customer-facing "end this call" API, and there should not
 * be one. This environment has no media provider -- already recorded product-wide as
 * unverified in docs/SQUAD_PARITY_LEDGER.md -- so the browser suite cannot reach that step
 * through a real room.
 *
 * WHAT THIS IS NOT
 *
 * It is not a bypass and it fakes nothing. It calls the REAL CallService transition, inside the
 * real application context, so the Call's terminal transaction -- and the Structured Output
 * scheduling hook that lives inside it -- runs exactly as in production. What it stands in for
 * is the media provider, not any Acalys rule.
 *
 * It refuses to run unless ACALYS_E2E_HARNESS=1 is set explicitly, so it can never be mistaken
 * for an operational tool or invoked by accident against a real deployment.
 *
 *   ACALYS_E2E_HARNESS=1 node dist/bin/e2e-call-lifecycle.js <orgId> <callId> <turnsJson>
 *
 * Run from the BUILD rather than through tsx, for the decorator-metadata reason documented in
 * structured-output-acceptance.ts.
 */
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module.js";
import { Database } from "../common/db/database.js";
import { callArtifactMessages, callArtifacts } from "../common/db/schema.js";
import { CallService } from "../modules/calls/call.service.js";

type Turn = { role: "user" | "assistant"; content: string };

async function main(): Promise<void> {
  if (process.env.ACALYS_E2E_HARNESS !== "1") {
    throw new Error("e2e-call-lifecycle refuses to run without ACALYS_E2E_HARNESS=1. It is a browser-suite harness, not an operational tool.");
  }

  const [orgId, callId, turnsJson] = process.argv.slice(2);
  if (!orgId || !callId || !turnsJson) {
    throw new Error("usage: e2e-call-lifecycle <orgId> <callId> <turnsJson>");
  }
  const turns = JSON.parse(turnsJson) as Turn[];

  const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    const database = context.get(Database);
    const calls = context.get(CallService);

    // The transcript the extraction will read. Written through the real schema so the executor
    // loads it by exactly the query it uses in production.
    const artifactId = `${callId}-transcript`;
    await database.db.insert(callArtifacts).values({
      id: artifactId,
      orgId,
      callId,
      kind: "transcript",
      state: "pending",
      desiredCapture: true,
    }).onConflictDoNothing();

    let sequence = 0;
    for (const turn of turns) {
      sequence += 1;
      await database.db.insert(callArtifactMessages).values({
        id: `${callId}-m${sequence}`,
        orgId,
        callId,
        artifactId,
        executionAttempt: 1,
        sequence,
        role: turn.role,
        content: turn.content,
        speakerLabel: turn.role === "user" ? "User" : "AI",
        msFromStart: sequence * 1000,
      }).onConflictDoNothing();
    }

    // The real transition. Structured Output scheduling happens INSIDE this transaction, which
    // is the whole reason the harness must not write the ended state itself.
    await calls.transition(orgId, callId, "ended", {
      actorType: "system",
      reason: "e2e.media_session_ended",
      endedReason: "customer-ended-call",
    });

    process.stdout.write(`ended ${callId}\n`);
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
