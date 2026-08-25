"use client";

/**
 * The account-wide Logs page: the assistant editor's Logs tab widened to every
 * assistant and squad, with an Assistants filter on each tab and an
 * Assistant / Squad column that links back to whoever ran the call.
 *
 * Tab panels mount under `key={tab}`, so switching tabs resets filters, columns
 * and sort to that tab's defaults.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Download, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { LOG_TABS, type LogTab } from "@/types/acalys-logs";
import { useUrlTab } from "@/lib/use-url-tab";
import { CallsLogsPanel } from "./CallsLogsPanel";
import { ChatLogsPanel } from "./ChatLogsPanel";
import { SessionsLogsPanel } from "./SessionsLogsPanel";
import { WebhooksLogsPanel } from "./WebhooksLogsPanel";
import { ApiLogsPanel } from "./ApiLogsPanel";

/** "Updated 30s ago" — ticks on its own, resets when Refresh is pressed. */
function useFreshness(refreshedAt: number): string {
  const [label, setLabel] = useState("just now");

  useEffect(() => {
    const render = () => {
      const seconds = Math.round((Date.now() - refreshedAt) / 1000);
      if (seconds < 5) setLabel("just now");
      else if (seconds < 60) setLabel(`${seconds}s ago`);
      else if (seconds < 3600) setLabel(`${Math.floor(seconds / 60)} min ago`);
      else setLabel(`${Math.floor(seconds / 3600)} h ago`);
    };
    render();
    const timer = window.setTimeout(render, 5000);
    return () => window.clearTimeout(timer);
  }, [refreshedAt]);

  return label;
}

export function LogsView() {
  // The tab lives on the URL, so a reload comes back on the tab that was being read rather
  // than resetting to the default. It was already READ from here; clicking a tab only ever
  // set local state, so the parameter was never written and the reload had nothing to find.
  const [tab, setTab] = useUrlTab<LogTab>("tab", LOG_TABS, "Calls");
  const [refreshedAt, setRefreshedAt] = useState(() => Date.now());
  /** Bumping this remounts the panel, which re-runs its query. */
  const [reloadKey, setReloadKey] = useState(0);
  const freshness = useFreshness(refreshedAt);

  const refresh = () => {
    setRefreshedAt(Date.now());
    setReloadKey((k) => k + 1);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex items-center gap-3 px-4 pt-4">
        <h1 className="text-xl font-semibold">Logs</h1>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-white/40">Updated {freshness}</span>
          <button
            type="button"
            onClick={refresh}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-2.5 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <span className="relative flex h-5 w-5 items-center justify-center">
              <span
                aria-hidden
                className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
              />
              <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
            </span>
            Composer
          </Link>
          <button
            type="button"
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-2.5 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <Download className="h-3.5 w-3.5" />
            Export All
          </button>
        </div>
      </div>

      {/* Tabs — underlined, like the live page's log switcher. */}
      <div className="mt-3 flex shrink-0 items-center gap-6 border-b border-zinc-800 px-4">
        {LOG_TABS.map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setTab(name)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 pb-2.5 pt-1 text-sm transition-colors",
              tab === name
                ? "border-teal-400 font-medium text-white"
                : "border-transparent text-white/60 hover:text-white",
            )}
          >
            {name}
          </button>
        ))}
      </div>

      <div key={`${tab}-${reloadKey}`} className="flex flex-1 flex-col overflow-hidden">
        {tab === "Calls" ? <CallsLogsPanel /> : null}
        {tab === "Chat" ? <ChatLogsPanel /> : null}
        {tab === "Sessions" ? <SessionsLogsPanel /> : null}
        {tab === "Webhooks" ? <WebhooksLogsPanel /> : null}
        {tab === "API" ? <ApiLogsPanel /> : null}
      </div>
    </div>
  );
}
