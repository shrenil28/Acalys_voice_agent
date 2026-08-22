import { sql } from "drizzle-orm";

/**
 * PostgreSQL transaction-scoped advisory locks used to serialize ordering mutations.
 *
 * We intentionally derive a 64-bit lock key inside PostgreSQL with hashtextextended so
 * every API/worker process contends on the same lock without sharing in-memory state.
 * Locks are acquired in lexical order to avoid lock-order inversions/deadlocks when a
 * mutation touches both a source and destination collection.
 */
export async function lockTextKeys(tx: any, keys: readonly string[]): Promise<void> {
  const ordered = [...new Set(keys)].sort();
  for (const key of ordered) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

export function assistantOrderKey(orgId: string, folderId: string | null): string {
  return `acalys:assistant-order:${orgId}:${folderId ?? "__root__"}`;
}

export function assistantRelocationKey(orgId: string): string {
  return `acalys:assistant-relocation:${orgId}`;
}

export function assistantFolderOrderKey(orgId: string): string {
  return `acalys:assistant-folder-order:${orgId}`;
}

export function assistantVersionOrderKey(orgId: string, assistantId: string): string {
  return `acalys:assistant-version-order:${orgId}:${assistantId}`;
}

export function assistantDraftActorKey(orgId: string, assistantId: string, actorKey: string): string {
  return `acalys:assistant-draft-actor:${orgId}:${assistantId}:${actorKey}`;
}

export function toolVersionOrderKey(orgId: string, toolId: string): string {
  return `acalys:tool-version-order:${orgId}:${toolId}`;
}
