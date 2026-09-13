"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { fetchModelCatalog, type ModelCatalogEntry, type ModelCatalogKind } from "@/lib/api/catalog";
import { dropClasses, pickDropDirection, PickerHeader, useDismiss } from "./panel-primitives";

/**
 * The model picker shared by the model and transcriber panels.
 *
 * One component because the two were the same picker with a different list, and both had the same
 * defect: each carried its own hard-coded catalogue and saved a model's DISPLAY NAME as its id, which
 * the provider refused at call time. This reads the server catalogue instead and hands back a
 * provider together with that provider's own model id.
 */

/** What the picker saves: a provider and that provider's own model id, never a display name. */
export type CatalogModelChoice<P extends string> = { provider: P; model: string };

const SORT_OPTIONS = ["Provider", "Model id"];

type Row<P extends string> = { provider: P; model: string; executable: boolean; custom?: true };

/**
 * The catalogue for one kind, loaded when the picker mounts -- which is when its panel opens.
 *
 * A failure is reported but never fatal: not being able to LIST models must not stop someone editing
 * the rest of the Assistant, and the saved model stays visible.
 */
function useCatalog<P extends string>(kind: ModelCatalogKind, isProvider: (key: string) => key is P) {
  const [entries, setEntries] = useState<ModelCatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await fetchModelCatalog({ kind }, controller.signal);
        // `selectable` decides which providers appear; `isProvider` only guards the type, so a
        // provider the server starts offering before the dashboard knows its key is skipped rather
        // than saved as a value the Assistant type cannot hold.
        if (!disposed) setEntries(rows.filter((row) => row.selectable && isProvider(row.provider)));
      } catch (failure) {
        if (disposed || controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Could not load the model catalogue.");
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [kind, isProvider]);

  return { entries, error };
}

export function CatalogModelPicker<P extends string>({
  kind,
  value,
  providerLabels,
  onChange,
  valueBadgeClassName = "bg-zinc-700",
}: {
  kind: ModelCatalogKind;
  /** The Assistant's saved selection, so the picker shows what is actually configured. */
  value: { provider: string; model: string };
  /** Every provider an Assistant may select for this kind, with its display label. */
  providerLabels: Readonly<Record<P, string>>;
  /** Also receives the chosen provider's catalogue entry, for settings that depend on its lists. */
  onChange: (choice: CatalogModelChoice<P>, entry: ModelCatalogEntry | undefined) => void;
  /** The closed button's provider badge colour, so each panel keeps its existing look. */
  valueBadgeClassName?: string;
}) {
  const isProvider = useMemo(
    () => (key: string): key is P => Object.prototype.hasOwnProperty.call(providerLabels, key),
    [providerLabels],
  );
  const label = (key: string) => (isProvider(key) ? providerLabels[key] : key);
  const { entries, error } = useCatalog(kind, isProvider);

  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("All");
  const [sort, setSort] = useState(SORT_OPTIONS[0]!);
  const ref = useDismiss(open, () => setOpen(false));

  const providerFilterLabels = useMemo(
    () => (entries ?? []).map((entry) => (isProvider(entry.provider) ? providerLabels[entry.provider] : entry.provider)),
    [entries, isProvider, providerLabels],
  );

  const rows = useMemo<Row<P>[]>(() => {
    const labelOf = (key: string) => (isProvider(key) ? providerLabels[key] : key);
    const needle = query.trim().toLowerCase();
    const listed: Row<P>[] = (entries ?? []).flatMap((entry) =>
      isProvider(entry.provider)
        ? (entry.models?.values ?? []).map((model): Row<P> => ({ provider: entry.provider as P, model, executable: entry.executable }))
        : [],
    );
    const filtered = listed.filter(
      (row) =>
        (provider === "All" || labelOf(row.provider) === provider) &&
        (row.model.toLowerCase().includes(needle) || labelOf(row.provider).toLowerCase().includes(needle)),
    );
    const sorted = [...filtered].sort((a, b) =>
      sort === "Provider"
        ? labelOf(a.provider).localeCompare(labelOf(b.provider)) || a.model.localeCompare(b.model)
        : a.model.localeCompare(b.model),
    );

    // A provider whose list accepts unlisted ids (a custom endpoint, an aggregator, Deepgram's
    // custom-trained models) can take any id the customer types. Offered only once a provider is
    // chosen, so an id is never saved under a provider the customer did not pick.
    const chosen = (entries ?? []).find((entry) => labelOf(entry.provider) === provider);
    const typed = query.trim();
    if (chosen && isProvider(chosen.provider) && chosen.models?.acceptsUnlisted && typed
      && !sorted.some((row) => row.model === typed)) {
      sorted.unshift({ provider: chosen.provider, model: typed, executable: chosen.executable, custom: true });
    }
    return sorted;
  }, [entries, query, provider, sort, isProvider, providerLabels]);

  const chosenAcceptsUnlisted = (entries ?? []).some(
    (entry) => label(entry.provider) === provider && entry.models?.acceptsUnlisted,
  );

  const emptyMessage = error
    ? "Could not load the model catalogue. The current model is unchanged."
    : entries === null
      ? "Loading models…"
      : chosenAcceptsUnlisted
        ? "Type a model id to use it with this provider."
        : "No models match.";

  const rowMeta = (row: Row<P>) => {
    const runs = row.executable ? "Runs in this deployment" : "Not runnable in this deployment yet";
    return `${label(row.provider)} · ${row.custom ? "Custom model id" : runs}`;
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          if (!open) setDirection(pickDropDirection(ref.current));
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between rounded-md border border-zinc-700 bg-black px-3 py-2.5 text-left transition-colors hover:border-zinc-600"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white", valueBadgeClassName)}>
            {label(value.provider).charAt(0)}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-white">{value.model || "No model selected"}</span>
            <span className="block truncate text-xs text-white/50">{label(value.provider)}</span>
          </span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {/* The open panel deliberately has no overflow-hidden — it would clip the
          provider/sort popovers, which are meant to overlay the model list. */}
      {open ? (
        <div className={cn("absolute left-0 right-0 z-50 rounded-md border border-zinc-700 bg-neutral-900 shadow-2xl", dropClasses(direction))}>
          <PickerHeader
            query={query}
            onQueryChange={setQuery}
            placeholder="Search provider models"
            sortOptions={SORT_OPTIONS}
            sortValue={sort}
            onSortChange={setSort}
            providers={providerFilterLabels}
            provider={provider}
            onProviderChange={setProvider}
          />
          <div className="max-h-[320px] overflow-y-auto overscroll-contain rounded-b-md pb-1">
            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-white/40">{emptyMessage}</p>
            ) : (
              rows.map((row) => {
                const selected = row.provider === value.provider && row.model === value.model;
                return (
                  <button
                    key={`${row.provider}:${row.model}:${row.custom ? "custom" : "listed"}`}
                    type="button"
                    onClick={() => {
                      onChange(
                        { provider: row.provider, model: row.model },
                        (entries ?? []).find((entry) => entry.provider === row.provider),
                      );
                      setOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-zinc-800",
                      selected && "bg-zinc-800/60",
                    )}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-zinc-700 text-[10px] font-bold text-white">
                      {label(row.provider).charAt(0)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-white">
                        {row.custom ? `Use “${row.model}”` : row.model}
                      </span>
                      <span className="block truncate text-xs text-white/50">{rowMeta(row)}</span>
                    </span>
                    {selected ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
