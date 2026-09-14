import { parseArgs } from "node:util";
import postgres from "postgres";
import { and, asc, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { modelLifecycleRecords } from "../common/db/schema.js";
import { newId } from "../common/security/ids.js";
import { databaseAuthorityNow } from "../common/db/authority-time.js";
import { env } from "../config/env.js";
import { lifecycleRecordInputIssues, resolveLifecycle, type LifecycleRecordInput } from "../modules/model-catalog/model-lifecycle.js";

/**
 * The operator entry point for the model lifecycle registry.
 *
 * Three verbs, and deliberately no delete or edit: `show` and `list` only read, and `record`
 * appends one record. Withdrawing an override is a new record (`--state unknown` or `active`, with
 * a reason), so the registry stays its own audit trail. There is no customer API for any of this.
 *
 *   show   --kind model --provider openai --model gpt-4o
 *   list   [--state retired]
 *   record --kind model --provider openai --model gpt-4-0314 --state retired
 *          --effective-at 2026-06-01 --source-kind provider
 *          --source-reference https://platform.openai.com/docs/deprecations
 *          [--replacement gpt-4o] [--reason "..."] --by ops@example.com
 */

function connect() {
  const client = postgres(env().DATABASE_URL, { max: 2, prepare: false });
  return { db: drizzle(client), close: async () => { await client.end({ timeout: 5 }); } };
}

const toRecord = (row: typeof modelLifecycleRecords.$inferSelect) => ({
  id: row.id, state: row.state, effectiveAt: row.effectiveAt, recordedAt: row.recordedAt,
  replacementModelId: row.replacementModelId, sourceKind: row.sourceKind,
});

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      kind: { type: "string", default: "model" },
      provider: { type: "string" },
      model: { type: "string" },
      state: { type: "string" },
      "effective-at": { type: "string" },
      "source-kind": { type: "string" },
      "source-reference": { type: "string" },
      replacement: { type: "string" },
      reason: { type: "string" },
      by: { type: "string" },
    },
    strict: true,
  });
  const { db, close } = connect();
  try {
    if (command === "show") {
      if (!values.provider || !values.model) throw new Error("Usage: show --kind <kind> --provider <provider> --model <model>");
      const rows = await db.select().from(modelLifecycleRecords).where(and(
        eq(modelLifecycleRecords.kind, values.kind as "model"),
        eq(modelLifecycleRecords.providerKey, values.provider),
        eq(modelLifecycleRecords.modelId, values.model),
      )).orderBy(desc(modelLifecycleRecords.recordedAt), desc(modelLifecycleRecords.id));
      const now = await databaseAuthorityNow(db);
      process.stdout.write(`${JSON.stringify({ current: resolveLifecycle(rows.map(toRecord), now), history: rows }, null, 2)}\n`);
      return;
    }

    if (command === "list") {
      const rows = await db.select().from(modelLifecycleRecords)
        .orderBy(asc(modelLifecycleRecords.kind), asc(modelLifecycleRecords.providerKey), asc(modelLifecycleRecords.modelId));
      const now = await databaseAuthorityNow(db);
      const grouped = new Map<string, Array<typeof modelLifecycleRecords.$inferSelect>>();
      for (const row of rows) {
        const key = `${row.kind}:${row.providerKey}:${row.modelId}`;
        grouped.set(key, [...(grouped.get(key) ?? []), row]);
      }
      for (const [key, group] of grouped) {
        const current = resolveLifecycle(group.map(toRecord), now);
        if (values.state && current.state !== values.state) continue;
        process.stdout.write(`${key}\t${current.state}${current.replacement ? `\treplacement=${current.replacement}` : ""}${current.pending ? `\tpending=${current.pending.state}@${current.pending.effectiveAt.toISOString()}` : ""}\n`);
      }
      return;
    }

    if (command === "record") {
      const input: LifecycleRecordInput = {
        kind: values.kind ?? "model",
        providerKey: values.provider ?? "",
        modelId: values.model ?? "",
        state: values.state ?? "",
        effectiveAt: values["effective-at"] ?? "",
        sourceKind: values["source-kind"] ?? "",
        sourceReference: values["source-reference"] ?? "",
        replacementModelId: values.replacement,
        reason: values.reason,
        recordedBy: values.by ?? "",
      };
      const issues = lifecycleRecordInputIssues(input);
      if (issues.length > 0) throw new Error(`Refused:\n- ${issues.join("\n- ")}`);
      const id = newId("modelLifecycleRecord");
      await db.insert(modelLifecycleRecords).values({
        id,
        kind: input.kind as "model",
        providerKey: input.providerKey.trim(),
        modelId: input.modelId.trim(),
        state: input.state as "retired",
        effectiveAt: new Date(input.effectiveAt),
        replacementModelId: input.replacementModelId?.trim() ?? null,
        sourceKind: input.sourceKind as "provider",
        sourceReference: input.sourceReference.trim(),
        reason: input.reason?.trim() ?? null,
        recordedBy: input.recordedBy.trim(),
      });
      process.stdout.write(`Recorded ${id}: ${input.kind}:${input.providerKey}:${input.modelId} -> ${input.state} (effective ${new Date(input.effectiveAt).toISOString()}, source ${input.sourceKind}).\n`);
      return;
    }

    throw new Error("Usage: model-lifecycle <show|list|record> [options]");
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
