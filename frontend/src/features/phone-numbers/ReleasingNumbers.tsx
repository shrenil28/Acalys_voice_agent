"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { phoneNumbersApi } from "@/lib/api/phone-numbers";
import { messageOf } from "@/lib/api/client";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";
import { LIFECYCLE_DOT, LIFECYCLE_LABELS, releaseSentence } from "./phone-number-lifecycle";

/**
 * Removed numbers whose carrier may still be sending calls to Acalys.
 *
 * A removed number used to vanish at once, even when its release could not finish, so the
 * customer had no way to learn that callers were being rejected. This section lists those numbers,
 * says what callers hear, and offers a retry for a release that is waiting on them. It renders
 * nothing when no release is pending, so the page is unchanged for nearly everyone.
 *
 * `refreshKey` changes when the main list does, so a number removed a moment ago appears here.
 */
export function ReleasingNumbers({ refreshKey, canWrite }: { refreshKey: unknown; canWrite: boolean }) {
  const [numbers, setNumbers] = useState<AcalysPhoneNumber[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    phoneNumbersApi.list(controller.signal, ["releasing", "release_blocked"]).then((rows) => {
      if (!controller.signal.aborted) { setNumbers(rows); setError(null); }
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(messageOf(cause));
    });
    return () => controller.abort();
  }, [refreshKey, reloadToken]);

  const retry = async (number: AcalysPhoneNumber) => {
    setRetrying(number.id); setError(null);
    try {
      const next = await phoneNumbersApi.retryRelease(number);
      setNumbers((rows) => rows.map((row) => row.id === next.id ? next : row));
    } catch (cause) {
      setError(messageOf(cause));
      setReloadToken((value) => value + 1);
    } finally {
      setRetrying(null);
    }
  };

  if (numbers.length === 0 && !error) return null;
  return (
    <section aria-label="Being released" className="mt-4 border-t border-zinc-800 pt-3">
      <h3 className="px-1 pb-2 text-[11px] font-medium uppercase tracking-wide text-white/40">
        Being released <span className="font-mono">{numbers.length}</span>
      </h3>
      {error ? <p role="alert" className="px-1 pb-2 text-xs text-rose-300">{error}</p> : null}
      <ul role="list" className="flex flex-col gap-2">
        {numbers.map((number) => {
          const state = LIFECYCLE_LABELS[number.lifecycle];
          return (
            <li key={number.id} className="rounded-lg border border-zinc-800 px-3 py-2">
              <div className="flex items-center gap-2">
                <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", LIFECYCLE_DOT[state.tone])} />
                <span className="truncate text-[13px] font-medium text-white">{number.label || number.number}</span>
                <span className="ml-auto shrink-0 text-[11px] text-white/50">{state.label}</span>
              </div>
              <p className="mt-1 text-[11px] leading-4 text-white/50">{releaseSentence(number.lifecycle, number.release)}</p>
              {number.lifecycle === "release_blocked" && canWrite ? (
                <button
                  type="button"
                  disabled={retrying !== null}
                  onClick={() => void retry(number)}
                  className="mt-2 h-7 cursor-pointer rounded-md border border-zinc-700 px-2.5 text-xs text-white/80 transition-colors hover:bg-zinc-800 disabled:cursor-default disabled:opacity-50"
                >
                  {retrying === number.id ? "Retrying…" : "Retry release"}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
