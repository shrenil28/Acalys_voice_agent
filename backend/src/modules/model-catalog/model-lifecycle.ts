import { and, eq, inArray } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { modelLifecycleRecords } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";

/**
 * The authoritative model lifecycle registry, and `MODEL_RETIRED`.
 *
 * Owner decision (14 September 2026):
 * - states are `active`, `deprecated`, `retired` and `unknown`, each record with provenance,
 *   timestamps and an optional replacement;
 * - only authoritative provider data or an audited operator override may mark a model retired;
 * - unknown lifecycle never blocks;
 * - a known-retired model is refused on a new publish and at admission;
 * - retirement is never inferred from catalogue absence or from provider errors.
 *
 * Nothing here looks at the catalogue or at provider responses. The only input is the registry.
 */

export const LIFECYCLE_STATES = ["active", "deprecated", "retired", "unknown"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];
export const LIFECYCLE_SOURCE_KINDS = ["provider", "operator"] as const;
export type LifecycleSourceKind = (typeof LIFECYCLE_SOURCE_KINDS)[number];

export type LifecycleRecord = {
  readonly id: string;
  readonly state: LifecycleState;
  readonly effectiveAt: Date;
  readonly recordedAt: Date;
  readonly replacementModelId: string | null;
  readonly sourceKind: LifecycleSourceKind;
};

export type ResolvedLifecycle = {
  readonly state: LifecycleState;
  readonly replacement?: string;
  readonly effectiveAt?: Date;
  readonly source?: LifecycleSourceKind;
  /** A newer record not yet in effect -- for example a retirement announced for a later date. */
  readonly pending?: { readonly state: LifecycleState; readonly effectiveAt: Date };
};

/**
 * The current lifecycle of one model from its records, as of `now` (database time).
 *
 * Records are ordered by when they were RECORDED, newest first, so a later correction supersedes
 * an earlier record whatever dates they carry. The current state is the newest record already in
 * effect. A newer record that takes effect later is reported as `pending` and changes nothing yet.
 * No record in effect is `unknown`.
 */
export function resolveLifecycle(records: readonly LifecycleRecord[], now: Date): ResolvedLifecycle {
  const ordered = [...records].sort((a, b) =>
    b.recordedAt.getTime() - a.recordedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const newest = ordered[0];
  const current = ordered.find((record) => record.effectiveAt.getTime() <= now.getTime());
  const pending = newest && newest !== current && newest.effectiveAt.getTime() > now.getTime()
    ? { pending: { state: newest.state, effectiveAt: newest.effectiveAt } }
    : {};
  if (!current) return { state: "unknown", ...pending };
  return {
    state: current.state,
    ...(current.replacementModelId ? { replacement: current.replacementModelId } : {}),
    effectiveAt: current.effectiveAt,
    source: current.sourceKind,
    ...pending,
  };
}

export type RetiredModelIssue = {
  readonly member?: string;
  readonly field: "model.model";
  readonly provider: string;
  readonly model: string;
  readonly replacement?: string;
  readonly effectiveAt: string;
  readonly source: LifecycleSourceKind;
};

type ModelSelection = { readonly memberName?: string; readonly snapshot: { readonly model: { readonly provider: string; readonly model: string } } };

/** Every retired model among the selections, judged by the lookup. Deprecated and unknown never block. */
export function retiredModelIssues(
  selections: readonly ModelSelection[],
  lookup: (provider: string, model: string) => ResolvedLifecycle,
): RetiredModelIssue[] {
  return selections.flatMap((selection) => {
    const { provider, model } = selection.snapshot.model;
    const lifecycle = lookup(provider, model);
    if (lifecycle.state !== "retired") return [];
    return [{
      ...(selection.memberName === undefined ? {} : { member: selection.memberName }),
      field: "model.model" as const,
      provider,
      model,
      ...(lifecycle.replacement ? { replacement: lifecycle.replacement } : {}),
      effectiveAt: lifecycle.effectiveAt!.toISOString(),
      source: lifecycle.source!,
    }];
  });
}

const lifecycleKey = (provider: string, model: string) => JSON.stringify([provider, model]);

/** Reads the lifecycle of every selected model in one query, resolved against database time. */
export async function readModelLifecyclesTx(
  tx: any,
  selections: readonly ModelSelection[],
): Promise<(provider: string, model: string) => ResolvedLifecycle> {
  const modelIds = [...new Set(selections.map((selection) => selection.snapshot.model.model))];
  if (modelIds.length === 0) return () => ({ state: "unknown" });
  const rows = await tx.select().from(modelLifecycleRecords).where(and(
    eq(modelLifecycleRecords.kind, "model"),
    inArray(modelLifecycleRecords.modelId, modelIds),
  )) as Array<typeof modelLifecycleRecords.$inferSelect>;
  const now = await databaseAuthorityNow(tx);
  const byKey = new Map<string, LifecycleRecord[]>();
  for (const row of rows) {
    const key = lifecycleKey(row.providerKey, row.modelId);
    const list = byKey.get(key) ?? [];
    list.push({
      id: row.id, state: row.state, effectiveAt: row.effectiveAt, recordedAt: row.recordedAt,
      replacementModelId: row.replacementModelId, sourceKind: row.sourceKind,
    });
    byKey.set(key, list);
  }
  return (provider, model) => resolveLifecycle(byKey.get(lifecycleKey(provider, model)) ?? [], now);
}

/**
 * Refuses a new publish or an admission that selects a known-retired model.
 *
 * Details name providers, models and the replacement only -- never the operator's reason or
 * identity, which belong to the registry's audit trail, not to a customer-visible refusal.
 */
export async function assertModelsNotRetiredTx(tx: any, selections: readonly ModelSelection[]): Promise<void> {
  if (selections.length === 0) return;
  const lookup = await readModelLifecyclesTx(tx, selections);
  const issues = retiredModelIssues(selections, lookup);
  if (issues.length === 0) return;
  const replacements = [...new Set(issues.flatMap((issue) => (issue.replacement ? [issue.replacement] : [])))];
  throw new ApiError(
    422,
    "MODEL_RETIRED",
    replacements.length > 0
      ? `The configuration uses a model its provider has retired. Switch to ${replacements.join(" or ")}.`
      : "The configuration uses a model its provider has retired. Choose a current model from the model catalogue.",
    { issues },
  );
}

export type LifecycleRecordInput = {
  kind: string;
  providerKey: string;
  modelId: string;
  state: string;
  effectiveAt: string;
  sourceKind: string;
  sourceReference: string;
  replacementModelId?: string | undefined;
  reason?: string | undefined;
  recordedBy: string;
};

/**
 * What is wrong with an operator's record request, before it reaches the database.
 *
 * Mirrors the table's CHECK constraints so the CLI fails with a readable message; the constraints
 * remain the guarantee.
 */
export function lifecycleRecordInputIssues(input: LifecycleRecordInput): string[] {
  const issues: string[] = [];
  const blank = (value: string | undefined) => value === undefined || value.trim().length === 0;
  if (!["model", "transcriber", "voice"].includes(input.kind)) issues.push("--kind must be model, transcriber or voice.");
  if (blank(input.providerKey)) issues.push("--provider is required.");
  if (blank(input.modelId) || input.modelId.trim().length > 200) issues.push("--model is required (at most 200 characters).");
  if (!(LIFECYCLE_STATES as readonly string[]).includes(input.state)) issues.push(`--state must be one of ${LIFECYCLE_STATES.join(", ")}.`);
  if (Number.isNaN(Date.parse(input.effectiveAt))) issues.push("--effective-at must be an ISO 8601 date or timestamp.");
  if (!(LIFECYCLE_SOURCE_KINDS as readonly string[]).includes(input.sourceKind)) issues.push("--source-kind must be provider or operator.");
  if (blank(input.sourceReference) || input.sourceReference.length > 2048) issues.push("--source-reference is required (at most 2048 characters).");
  if (input.sourceKind === "provider" && !input.sourceReference.startsWith("https://")) {
    issues.push("A provider record must reference the provider's own publication (an https:// URL).");
  }
  if (input.sourceKind === "operator" && blank(input.reason)) issues.push("An operator override must give a --reason.");
  if (blank(input.recordedBy) || input.recordedBy.trim().length > 200) issues.push("--by (the operator recording this) is required.");
  if (input.replacementModelId !== undefined) {
    if (!["deprecated", "retired"].includes(input.state)) issues.push("--replacement only applies to deprecated or retired records.");
    if (input.replacementModelId === input.modelId) issues.push("--replacement cannot name the model itself.");
  }
  return issues;
}
