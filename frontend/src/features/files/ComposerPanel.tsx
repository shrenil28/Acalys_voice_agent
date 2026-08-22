"use client";

/**
 * Composer docked to the right of a page.
 *
 * The full Composer at `/` owns threads, suggestion cards, and history; this is
 * the ask-a-question strip that pages open beside their own content, so it
 * keeps only the greeting and the input bar.
 */

import { useState } from "react";
import { ArrowUp, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";

export function ComposerPanel({ onClose }: { onClose: () => void }) {
  const [value, setValue] = useState("");
  const [messages, setMessages] = useState<string[]>([]);

  const hasContent = value.trim().length > 0;

  const send = () => {
    if (!hasContent) return;
    setMessages((prev) => [...prev, value.trim()]);
    setValue("");
  };

  return (
    <aside
      aria-label="Composer"
      className="flex h-full w-[410px] shrink-0 flex-col border-l border-zinc-800 bg-neutral-900"
    >
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-zinc-800 px-3">
        <span className="relative flex h-5 w-5 items-center justify-center">
          <span
            aria-hidden
            className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
          />
          <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
        </span>
        <h2 className="flex-1 text-sm font-semibold text-white">Composer</h2>
        <button
          type="button"
          aria-label="Close Composer"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {messages.length > 0 ? (
        <div className="hide-scrollbar flex flex-1 flex-col gap-3 overflow-y-auto p-4">
          {messages.map((message, i) => (
            <div key={i} className="flex w-full justify-end">
              <div className="max-w-[80%] rounded-2xl bg-white/10 px-4 py-2 text-sm text-white">
                {message}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-5 px-8 text-center">
          <span className="relative flex h-10 w-10 items-center justify-center">
            <span
              aria-hidden
              className="absolute h-12 w-12 animate-pulse rounded-full bg-primary/20 blur-xl"
            />
            <ComposerIcon className="relative z-10 h-8 w-8 text-teal-400" />
          </span>
          <p className="text-sm leading-6 text-white/70">
            Ask anything about your agents, calls, or workflows.
          </p>
        </div>
      )}

      <div className="shrink-0 p-3">
        <div className="flex items-end gap-1 rounded-3xl border border-white/10 bg-white/[0.06] p-1.5">
          <button
            type="button"
            aria-label="Add attachment"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/5 text-white/50 transition-colors hover:bg-white/10"
          >
            <Plus className="h-4 w-4" />
          </button>
          <textarea
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            rows={1}
            placeholder="Rewrite my prompt"
            aria-label="Ask Composer"
            className="ml-1 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm text-white outline-none placeholder:text-white/50"
          />
          <button
            type="button"
            aria-label="Send message"
            onClick={send}
            disabled={!hasContent}
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed",
              hasContent ? "cursor-pointer bg-primary text-white" : "bg-white/10 text-white/30",
            )}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
