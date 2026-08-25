"use client";

/**
 * View state that belongs in the URL.
 *
 * A tab or a filter held only in component state is lost on reload: the page comes back on
 * its defaults rather than on what was being read. Putting it in the query string also makes
 * a filtered view linkable and shareable, and makes Back mean what it looks like it means.
 *
 * All of these follow the convention the Calls panel already used for `squads` and `call`:
 * read through `useSearchParams`, write by copying the existing params so unrelated state on
 * the URL survives, and `replace` rather than `push` so adjusting a filter does not bury the
 * previous page under a history entry per keystroke.
 *
 * A value equal to the default is written as the ABSENCE of its parameter. That keeps a clean
 * URL and the default view the same thing, and stops an unfiltered page accumulating a tail
 * of parameters that say "nothing is selected".
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** One place that knows how to write a parameter, so every hook here behaves identically. */
function useParamWriter() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  return useCallback(
    (updates: Record<string, string | null>) => {
      const params = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(updates)) {
        if (value === null) params.delete(key);
        else params.set(key, value);
      }
      const search = params.toString();
      router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );
}

/**
 * A tab, validated against the tabs that actually exist.
 *
 * An unrecognised value falls back rather than rendering nothing: the parameter is
 * user-editable, and a typo in a shared link should not produce a blank page.
 */
export function useUrlTab<T extends string>(
  param: string,
  tabs: readonly T[],
  fallback: T,
): readonly [T, (next: T) => void] {
  const searchParams = useSearchParams();
  const write = useParamWriter();

  const raw = searchParams.get(param);
  const tab = raw !== null && (tabs as readonly string[]).includes(raw) ? (raw as T) : fallback;

  const setTab = useCallback(
    (next: T) => write({ [param]: next === fallback ? null : next }),
    [fallback, param, write],
  );

  return [tab, setTab] as const;
}

/** Free text, such as a search box. Callers debounce before calling the setter. */
export function useUrlString(
  param: string,
  fallback = "",
): readonly [string, (next: string) => void] {
  const searchParams = useSearchParams();
  const write = useParamWriter();

  const value = searchParams.get(param) ?? fallback;
  const setValue = useCallback(
    (next: string) => write({ [param]: next.trim() === fallback.trim() ? null : next }),
    [fallback, param, write],
  );

  return [value, setValue] as const;
}

/**
 * A set of selected values, stored comma-separated.
 *
 * Sorted and de-duplicated on write so the same selection always produces the same URL --
 * otherwise two identical views would have different links, and any cache keyed on the query
 * string would miss.
 */
export function useUrlList<T extends string = string>(
  param: string,
  allowed?: readonly T[],
): readonly [T[], (next: T[]) => void] {
  const searchParams = useSearchParams();
  const write = useParamWriter();
  const raw = searchParams.get(param);

  const value = useMemo(() => {
    if (!raw) return [] as T[];
    const parsed = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
    const unique = [...new Set(parsed)];
    // An unknown entry is dropped rather than passed through: these values reach queries and
    // a hand-edited URL should not be able to smuggle one in.
    return (allowed ? unique.filter((entry) => (allowed as readonly string[]).includes(entry)) : unique) as T[];
  }, [allowed, raw]);

  const setValue = useCallback(
    (next: T[]) => {
      const normalized = [...new Set(next.map((entry) => entry.trim()).filter(Boolean))].sort();
      write({ [param]: normalized.length ? normalized.join(",") : null });
    },
    [param, write],
  );

  return [value, setValue] as const;
}

/**
 * A search box whose value survives a reload without writing one URL per keystroke.
 *
 * The input stays responsive because typing updates local state; the URL catches up once
 * typing pauses. Writing on every keystroke would put a navigation between each character.
 *
 * The committed value is also adopted back into the box when it changes underneath -- Back,
 * Forward, or following a link with the parameter set -- but only when it really changed, so
 * an in-flight edit is never clobbered by the value it is on its way to replacing.
 */
export function useUrlDebouncedString(
  param: string,
  delay = 250,
): readonly [string, (next: string) => void] {
  const [committed, setCommitted] = useUrlString(param);
  const [draft, setDraft] = useState(committed);
  const [seen, setSeen] = useState(committed);

  // Adjusted during render rather than in an effect. This reacts to an external value
  // changing, and doing it in an effect would render the stale text once before correcting it.
  if (committed !== seen) {
    // Adopt the committed value ONLY when nothing has been typed since the last sync.
    //
    // The commit lands one render after the debounce fires, and the box is still live in
    // between. Adopting unconditionally overwrote the newer draft with the value on its way
    // out: type "ril", pause, type "e", and the URL's "ril" replaced "rile". The next effect
    // then saw draft === committed and never wrote the missing character, so it was simply
    // lost from a search box mid-keystroke.
    const untouchedSinceLastSync = draft === seen;
    setSeen(committed);
    if (untouchedSinceLastSync) setDraft(committed);
  }

  useEffect(() => {
    if (draft === committed) return;
    const timer = window.setTimeout(() => setCommitted(draft), delay);
    return () => window.clearTimeout(timer);
  }, [draft, committed, delay, setCommitted]);

  return [draft, setDraft] as const;
}

/**
 * The empty selection, for lists whose default is non-empty.
 *
 * Absence of a parameter means "the default". For a list that defaults to something, that
 * leaves no way to say "I deselected everything" -- writing nothing would silently restore
 * the default on the next read. An explicit token distinguishes the two.
 */
const EMPTY_SELECTION = "none";

/**
 * A set of selected values whose default is a non-empty list -- active filter chips, visible
 * columns. Absence means the default; the empty selection is written explicitly.
 */
export function useUrlListWithDefault<T extends string = string>(
  param: string,
  fallback: readonly T[],
  allowed?: readonly T[],
): readonly [T[], (next: T[]) => void] {
  const searchParams = useSearchParams();
  const write = useParamWriter();
  const raw = searchParams.get(param);
  // Keyed on contents, not identity: callers legitimately pass an inline array literal, which
  // is a new object every render and would otherwise recompute and hand back a new setter
  // each time -- enough to retrigger any effect that depends on it.
  const fallbackKey = fallback.join(",");

  const value = useMemo(() => {
    if (raw === null) return fallbackKey ? (fallbackKey.split(",") as T[]) : ([] as T[]);
    if (raw === EMPTY_SELECTION) return [] as T[];
    const parsed = [...new Set(raw.split(",").map((entry) => entry.trim()).filter(Boolean))];
    return (allowed ? parsed.filter((entry) => (allowed as readonly string[]).includes(entry)) : parsed) as T[];
  }, [allowed, fallbackKey, raw]);

  const setValue = useCallback(
    (next: T[]) => {
      const normalized = [...new Set(next.map((entry) => entry.trim()).filter(Boolean))];
      const defaults = fallbackKey ? fallbackKey.split(",") : [];
      const sameAsDefault =
        normalized.length === defaults.length && normalized.every((entry) => defaults.includes(entry));
      if (sameAsDefault) write({ [param]: null });
      else write({ [param]: normalized.length ? normalized.join(",") : EMPTY_SELECTION });
    },
    [fallbackKey, param, write],
  );

  return [value, setValue] as const;
}

/** A bounded number, such as a page size. Anything unparseable falls back. */
export function useUrlNumber(
  param: string,
  fallback: number,
  allowed?: readonly number[],
): readonly [number, (next: number) => void] {
  const searchParams = useSearchParams();
  const write = useParamWriter();

  const raw = searchParams.get(param);
  const parsed = raw === null ? Number.NaN : Number(raw);
  const value =
    Number.isFinite(parsed) && (!allowed || allowed.includes(parsed)) ? parsed : fallback;

  const setValue = useCallback(
    (next: number) => write({ [param]: next === fallback ? null : String(next) }),
    [fallback, param, write],
  );

  return [value, setValue] as const;
}

/**
 * Several parameters written together.
 *
 * Filters that change as a group -- a date range's preset and its custom bounds -- must land
 * in one navigation. Writing them one at a time would make each write read the params from
 * before the previous one committed, and the earlier value would be silently dropped.
 */
export function useUrlBatch(): (updates: Record<string, string | null>) => void {
  return useParamWriter();
}
