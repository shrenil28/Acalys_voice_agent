"use client";

/**
 * Table sort, on the URL.
 *
 * Stored as `column:direction` -- one parameter rather than two, because the pair is only
 * ever meaningful together and a half-written sort has no sensible reading.
 *
 * The column is not validated against a fixed list here: each table has its own columns, and
 * an unknown key already means "no sort" to `backendSort`, which falls back to the default
 * ordering rather than passing anything through to a query.
 */

import { useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { useUrlBatch } from "@/lib/url-state";
import type { LogSort } from "./LogsDataTable";

export function useUrlSort(param: string): readonly [LogSort | null, (next: LogSort | null) => void] {
  const searchParams = useSearchParams();
  const write = useUrlBatch();

  const raw = searchParams.get(param);
  let sort: LogSort | null = null;
  if (raw) {
    const separator = raw.lastIndexOf(":");
    const key = separator === -1 ? "" : raw.slice(0, separator);
    const dir = separator === -1 ? "" : raw.slice(separator + 1);
    if (key && (dir === "asc" || dir === "desc")) sort = { key, dir };
  }

  const setSort = useCallback(
    (next: LogSort | null) => write({ [param]: next ? `${next.key}:${next.dir}` : null }),
    [param, write],
  );

  return [sort, setSort] as const;
}
