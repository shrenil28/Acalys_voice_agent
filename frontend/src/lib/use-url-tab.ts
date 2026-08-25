"use client";

/**
 * Keep a page's active tab in the URL.
 *
 * A tab held only in component state is lost on reload: the page comes back on whichever tab
 * is the default, which is not the one the user was reading. Putting it in the query string
 * also makes the view linkable and survives Back.
 *
 * Reading and writing follow the convention already used for the Calls filters and the open
 * call: read through `useSearchParams`, write by copying the existing params so unrelated
 * state on the URL is preserved, and `replace` rather than `push` so switching tabs does not
 * bury the previous page under history entries.
 *
 * The default tab is written as the ABSENCE of the parameter, so the clean URL and the
 * default tab are the same thing and a link without the parameter still lands correctly.
 */

import { useCallback } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function useUrlTab<T extends string>(
  param: string,
  tabs: readonly T[],
  fallback: T,
): readonly [T, (next: T) => void] {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const raw = searchParams.get(param);
  // An unrecognised value falls back rather than rendering nothing: the parameter is
  // user-editable, and a typo in a shared link should not produce an empty page.
  const tab = raw !== null && (tabs as readonly string[]).includes(raw) ? (raw as T) : fallback;

  const setTab = useCallback(
    (next: T) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next === fallback) params.delete(param);
      else params.set(param, next);
      const search = params.toString();
      router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
    },
    [fallback, param, pathname, router, searchParams],
  );

  return [tab, setTab] as const;
}
