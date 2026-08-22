"use client";

/**
 * Monitoring → Notifiers.
 *
 * The destinations a monitor threshold can alert. They're also created inline
 * from the monitor editor, so this page shares `useNotifiers` with it — a
 * notifier made there shows up here and vice versa.
 */

import { useState } from "react";
import Link from "next/link";
import { Bell, Mail, Plus, Trash2, Webhook } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon, SlackIcon } from "@/components/dashboard/icons";
import { NotifierEditor } from "./NotifierEditor";
import { NOTIFIER_LABEL, useNotifiers, type NotifierKind } from "@/features/monitoring/use-notifiers";

const KIND_ICON: Record<NotifierKind, { icon: React.ReactNode; badge: string }> = {
  email: {
    icon: <Mail className="h-4 w-4 text-blue-400" />,
    badge: "border-blue-500/30 bg-blue-500/10",
  },
  slack: {
    icon: <SlackIcon className="h-4 w-4 text-white" />,
    badge: "border-zinc-600/50 bg-zinc-700/20",
  },
  webhook: {
    icon: <Webhook className="h-4 w-4 text-fuchsia-400" />,
    badge: "border-fuchsia-500/30 bg-fuchsia-500/10",
  },
};

export function NotifiersView() {
  const { notifiers, hydrated, addNotifier, deleteNotifier } = useNotifiers();
  const [editing, setEditing] = useState(false);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Notifiers</h1>
        <span className="rounded bg-violet-500/15 px-2 py-0.5 text-xs font-medium text-violet-300">
          Alpha
        </span>

        <div className="ml-auto flex items-center gap-2">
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
            onClick={() => setEditing(true)}
            className="flex h-8 cursor-pointer items-center rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            New Notifier
          </button>
        </div>
      </div>

      <div className="shrink-0 border-b border-zinc-800 px-4 py-3">
        <p className="text-sm font-semibold text-white">Notifiers send monitor alerts to your team.</p>
        <p className="mt-1 text-sm text-white/50">
          Create email, Slack, or webhook destinations here, then attach them to monitors.
        </p>
      </div>

      {/* Nothing renders until storage is read, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="grow" />
      ) : notifiers.length === 0 ? (
        <div className="flex grow flex-col items-center justify-center px-6 text-center">
          <Bell className="h-14 w-14 text-white/25" strokeWidth={1.25} />
          <h2 className="mt-6 text-2xl font-semibold text-white">No Notifiers Configured</h2>
          <p className="mt-3 max-w-[420px] text-sm leading-6 text-white/50">
            Create an email, Slack, or webhook destination, then attach it to a monitor.
          </p>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="mt-7 flex h-11 w-[330px] cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Notifier
          </button>
        </div>
      ) : (
        <div className="hide-scrollbar grow overflow-y-auto p-4">
          <ul role="list" className="mx-auto flex max-w-[855px] flex-col gap-2">
            {notifiers.map((notifier) => {
              const kind = KIND_ICON[notifier.kind];
              return (
                <li
                  key={notifier.id}
                  className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3"
                >
                  <span
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border",
                      kind.badge,
                    )}
                  >
                    {kind.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-white">
                      {notifier.name || notifier.value}
                    </span>
                    <span className="block truncate text-xs text-white/40">
                      {NOTIFIER_LABEL[notifier.kind]}
                      {notifier.name ? ` · ${notifier.value}` : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Delete ${notifier.name || notifier.value}`}
                    onClick={() => deleteNotifier(notifier.id)}
                    className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {editing ? (
        <NotifierEditor onClose={() => setEditing(false)} onSave={addNotifier} />
      ) : null}
    </div>
  );
}
