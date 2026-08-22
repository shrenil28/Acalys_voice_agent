"use client";

/**
 * "Add new notifier" — a full-screen editor layered over the dashboard rather
 * than a route, which is why the sidebar disappears while it's open.
 *
 * The three destination types share the name field and nothing else, so each
 * one's body is its own block below the type picker.
 */

import { useEffect, useState } from "react";
import { Lock, Mail, Plus, Save, Trash2, Webhook, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { SlackIcon } from "@/components/dashboard/icons";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import {
  AUTH_TYPES,
  DEFAULT_WEBHOOK_TIMEOUT,
  SLACK_APPS_URL,
  SLACK_SETUP_STEPS,
} from "./notifier-options";
import {
  type NotifierDraft,
  type NotifierHeader,
  type NotifierKind,
} from "@/features/monitoring/use-notifiers";

const TYPE_CARDS: { kind: NotifierKind; label: string; icon: React.ReactNode }[] = [
  { kind: "email", label: "Email", icon: <Mail className="h-5 w-5 text-blue-500" /> },
  { kind: "slack", label: "Slack", icon: <SlackIcon className="h-5 w-5 text-white" /> },
  { kind: "webhook", label: "Webhook", icon: <Webhook className="h-5 w-5 text-fuchsia-400" /> },
];

const INPUT =
  "h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60";

export function NotifierEditor({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (draft: NotifierDraft) => void;
}) {
  const [kind, setKind] = useState<NotifierKind>("email");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [timeout, setTimeoutSeconds] = useState(DEFAULT_WEBHOOK_TIMEOUT);
  const [authOpen, setAuthOpen] = useState(false);
  const [authType, setAuthType] = useState("none");
  const [headers, setHeaders] = useState<NotifierHeader[]>([]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Each type collects a different destination, so switching clears it.
  const pickKind = (next: NotifierKind) => {
    setKind(next);
    setValue("");
  };

  const canSave =
    value.trim() !== "" && (kind !== "webhook" || name.trim() !== "");

  const save = () => {
    if (!canSave) return;
    onSave({
      kind,
      value,
      name: name.trim() || undefined,
      ...(kind === "webhook"
        ? { timeoutSeconds: timeout, authType, headers: headers.filter((h) => h.key.trim() !== "") }
        : {}),
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[80] flex flex-col overflow-hidden bg-neutral-950 font-sans text-white">
      <div className="flex shrink-0 items-center gap-3 px-8 py-5">
        <h1 className="text-lg font-semibold text-white">Add new notifier</h1>

        <div className="ml-auto flex items-center gap-3">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer px-2 text-sm font-medium text-white/90 transition-colors hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={save}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Save className="h-4 w-4" />
            Save
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto border-t border-zinc-800/70 px-4 pb-16 pt-8">
        <div className="mx-auto w-full max-w-[855px]">
          <span className="mb-3 block text-sm font-medium text-white">Select type</span>
          <div className="grid grid-cols-3 gap-4">
            {TYPE_CARDS.map((card) => (
              <button
                key={card.kind}
                type="button"
                aria-pressed={kind === card.kind}
                onClick={() => pickKind(card.kind)}
                className={cn(
                  "flex h-[95px] cursor-pointer flex-col items-center justify-center gap-2.5 rounded-lg border bg-neutral-900/40 transition-colors",
                  kind === card.kind
                    ? "border-teal-500/70 bg-neutral-900"
                    : "border-zinc-800 hover:border-zinc-700",
                )}
              >
                {card.icon}
                <span className="text-sm text-white">{card.label}</span>
              </button>
            ))}
          </div>

          {kind === "slack" ? (
            <div className="mt-6 rounded-lg border border-zinc-800 p-5">
              <h2 className="text-sm font-medium text-white">Setup Instructions</h2>
              <ol className="mt-3 space-y-2">
                {SLACK_SETUP_STEPS.map((step, i) => (
                  <li key={step} className="text-sm leading-5 text-white/60">
                    {i + 1}. {step}
                    {i === 0 ? (
                      <>
                        {" "}
                        <a
                          href={SLACK_APPS_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="text-teal-400 transition-colors hover:text-teal-300 hover:underline"
                        >
                          Slack Apps
                        </a>
                      </>
                    ) : null}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          <div className="mt-6">
            <label htmlFor="notifier-name" className="mb-2 block text-sm font-medium text-white">
              {kind === "slack" ? (
                "Channel name"
              ) : kind === "email" ? (
                <>
                  Name <span className="font-normal text-white/45">(optional)</span>
                </>
              ) : (
                "Name"
              )}
            </label>
            <input
              id="notifier-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Notifier name"
              className={INPUT}
            />
          </div>

          <div className="mt-6">
            <label htmlFor="notifier-value" className="mb-2 block text-sm font-medium text-white">
              {kind === "email"
                ? "Email address"
                : kind === "slack"
                  ? "Slack Webhook URL"
                  : "Webhook URL"}
            </label>
            <input
              id="notifier-value"
              type={kind === "email" ? "email" : "text"}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={kind === "email" ? "Email address" : "Webhook URL"}
              className={INPUT}
            />
          </div>

          {kind === "webhook" ? (
            <>
              <div className="mt-6">
                <label htmlFor="notifier-timeout" className="mb-2 block text-sm font-medium text-white">
                  Timeout (Seconds)
                </label>
                <input
                  id="notifier-timeout"
                  type="number"
                  min={1}
                  max={300}
                  value={timeout}
                  onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                  className={INPUT}
                />
              </div>

              <div className="mt-6 rounded-lg border border-zinc-800">
                <button
                  type="button"
                  aria-expanded={authOpen}
                  onClick={() => setAuthOpen((v) => !v)}
                  className="flex w-full cursor-pointer items-center gap-3 p-4 text-left"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-white/70">
                    <Lock className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-white">Authorization</span>
                    <span className="block text-xs text-white/45">
                      Configure authentication for API requests
                    </span>
                  </span>
                  <ChevronToggle open={authOpen} />
                </button>

                {authOpen ? (
                  <div className="border-t border-zinc-800/70 p-4">
                    <span className="mb-2 block text-sm font-medium text-white">
                      Authentication Type
                    </span>
                    <FilterSelect
                      value={authType}
                      options={AUTH_TYPES}
                      placeholder="None"
                      clearable={false}
                      triggerClassName="h-10"
                      onChange={(v) => v && setAuthType(v)}
                    />
                  </div>
                ) : null}
              </div>

              <div className="mt-6 flex items-center justify-between">
                <span className="text-sm font-medium text-white">HTTP Headers</span>
                <button
                  type="button"
                  onClick={() =>
                    setHeaders((prev) => [...prev, { id: crypto.randomUUID(), key: "", value: "" }])
                  }
                  className="flex cursor-pointer items-center gap-1.5 text-sm text-white/60 transition-colors hover:text-white"
                >
                  <Plus className="h-4 w-4" />
                  Add Header
                </button>
              </div>

              {headers.length === 0 ? (
                <div className="mt-3 rounded-lg border border-dashed border-zinc-800 py-8 text-center text-sm text-white/40">
                  No headers Configured
                </div>
              ) : (
                <div className="mt-3 space-y-2">
                  {headers.map((header) => (
                    <div key={header.id} className="flex items-center gap-2">
                      <input
                        value={header.key}
                        onChange={(e) =>
                          setHeaders((prev) =>
                            prev.map((h) => (h.id === header.id ? { ...h, key: e.target.value } : h)),
                          )
                        }
                        placeholder="Key"
                        aria-label="Header key"
                        className={cn(INPUT, "flex-1")}
                      />
                      <input
                        value={header.value}
                        onChange={(e) =>
                          setHeaders((prev) =>
                            prev.map((h) =>
                              h.id === header.id ? { ...h, value: e.target.value } : h,
                            ),
                          )
                        }
                        placeholder="Value"
                        aria-label="Header value"
                        className={cn(INPUT, "flex-1")}
                      />
                      <button
                        type="button"
                        aria-label="Remove header"
                        onClick={() => setHeaders((prev) => prev.filter((h) => h.id !== header.id))}
                        className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md bg-zinc-800/70 text-white/50 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ChevronToggle({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
