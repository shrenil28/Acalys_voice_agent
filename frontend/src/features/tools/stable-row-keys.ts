"use client";

import { useState } from "react";

/**
 * React keys for editor rows that survive the server renaming their ids.
 *
 * A row the dashboard adds gets a client id, and the server replaces every nested id it has not
 * stored before with one of its own (`stabilizeArrayIds` in the Tool service) -- the server stays
 * the authority for ids. When the autosave lands, the editor adopts the server copy. Keyed by
 * `id`, every freshly added row then looked like a different row to React and was rebuilt: an open
 * file picker closed and a half-typed field lost focus, a moment after the customer had added it.
 *
 * Keys are reconciled by position instead:
 * - an id seen before keeps its key;
 * - a row whose id is new, sitting where a row that has since disappeared used to be, in a list of
 *   the same length, is that row renamed in place, and inherits its key;
 * - anything else is a genuinely new row and is keyed by its own id.
 */
export function reconcileRowKeys(
  previousIds: readonly string[],
  previousKeys: readonly string[],
  nextIds: readonly string[],
): string[] {
  const keyById = new Map(previousIds.map((id, index) => [id, previousKeys[index]!]));
  const stillPresent = new Set(nextIds);
  const sameLength = previousIds.length === nextIds.length;
  const used = new Set<string>();
  return nextIds.map((id, index) => {
    const known = keyById.get(id);
    const renamedFrom = previousIds[index];
    const inherited = sameLength && renamedFrom !== undefined && !stillPresent.has(renamedFrom)
      ? previousKeys[index]
      : undefined;
    const candidate = known ?? inherited ?? id;
    // Two rows can never share a key, however the ids moved. The id alone is not a safe fallback:
    // a new row's id can equal the key a renamed row just inherited, so suffix until unused.
    let key = candidate;
    for (let attempt = 1; used.has(key); attempt += 1) key = `${id}~${attempt}`;
    used.add(key);
    return key;
  });
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * The hook form of `reconcileRowKeys`.
 *
 * The previous ids and keys live in state, not a ref: a render may run more than once before it
 * commits, and a ref written during render would remember a render that never happened. When the
 * ids change, the new keys are stored during this same render -- React's documented way to derive
 * state from a prop's previous value -- and returned at once, so no frame renders with the old
 * keys.
 */
export function useStableRowKeys(items: readonly { readonly id: string }[]): string[] {
  const ids = items.map((item) => item.id);
  const [remembered, setRemembered] = useState<{ ids: string[]; keys: string[] }>(() => ({ ids, keys: ids }));
  if (sameIds(remembered.ids, ids)) return remembered.keys;
  const keys = reconcileRowKeys(remembered.ids, remembered.keys, ids);
  setRemembered({ ids, keys });
  return keys;
}
