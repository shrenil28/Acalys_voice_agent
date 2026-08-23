"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, ArrowUp, MessageSquarePlus, Download, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ComposerIcon,
  HammerIcon,
  BugIcon,
  ChartIcon,
  FlaskIcon,
  SidebarCollapseIcon,
} from "@/components/dashboard/icons";

type SuggestionCard = {
  id: string;
  icon: typeof HammerIcon;
  title: string;
  description: string;
  prompt: string;
};

const SUGGESTION_CARDS: SuggestionCard[] = [
  {
    id: "build",
    icon: HammerIcon,
    title: "Build",
    description: "Walk me through building an agent",
    prompt: "Walk me through building an agent",
  },
  {
    id: "debug",
    icon: BugIcon,
    title: "Debug",
    description: "Diagnose recent call failures",
    prompt: "Diagnose recent call failures",
  },
  {
    id: "analyze",
    icon: ChartIcon,
    title: "Analyze",
    description: "Review call analytics for the week",
    prompt: "Review call analytics for the week",
  },
  {
    id: "test",
    icon: FlaskIcon,
    title: "Test",
    description: "Start a test call with my agent",
    prompt: "Start a test call with my agent",
  },
];

const PLACEHOLDER_TEXTS = [
  "Launch an outbound campaign",
  "Trigger an outbound call",
  "Fix agent interruptions",
];

type Message = {
  id: string;
  role: "user";
  text: string;
};

export function ComposerMain({
  onFirstMessage,
  threadsPanelVisible = true,
  onToggleThreadsPanel,
  onNewChat,
  activeThreadTitle,
  onDeleteActiveThread,
}: {
  /** Fired once, with the message text, the first time this session sends a message —
   * lets the parent auto-title a still-unnamed thread from what the user actually asked. */
  onFirstMessage?: (text: string) => void;
  /** Whether the Threads list panel is currently shown — drives the header toggle's pressed state. */
  threadsPanelVisible?: boolean;
  /** Fired when the header's panel-toggle icon is clicked. */
  onToggleThreadsPanel?: () => void;
  /** Fired when the header's "+" (start new chat) icon is clicked — works even while
   * the Threads panel is hidden, unlike the panel's own "New thread" button. */
  onNewChat?: () => void;
  /** The active thread's title, if this session belongs to a saved thread — swaps the
   * header from the generic "Composer" label to the thread's own name + message count,
   * and reveals export/delete actions for the active thread. */
  activeThreadTitle?: string | null;
  /** Fired when the header's delete-thread icon is clicked. */
  onDeleteActiveThread?: () => void;
}) {
  const [inputValue, setInputValue] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [placeholderIndex, setPlaceholderIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (inputValue.length > 0) return;
    const interval = setInterval(() => {
      setPlaceholderIndex((prev) => (prev + 1) % PLACEHOLDER_TEXTS.length);
    }, 3000);
    return () => clearInterval(interval);
  }, [inputValue]);

  const handleCardClick = (prompt: string) => {
    setInputValue(prompt);
    textareaRef.current?.focus();
  };

  const handleAttachmentClick = () => {
    // TODO: attachment upload flow not implemented yet
    console.log("Attachment button clicked");
  };

  const handleSend = () => {
    const trimmed = inputValue.trim();
    if (!trimmed) return;
    if (messages.length === 0) {
      onFirstMessage?.(trimmed);
    }
    setMessages((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role: "user", text: trimmed },
    ]);
    setInputValue("");
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSend();
    }
  };

  const hasContent = inputValue.length > 0;
  const hasMessages = messages.length > 0;
  // The header only swaps to the "open thread" layout (title + count + export/delete)
  // once there's both a named thread AND actual content in it — a freshly-created,
  // still-unnamed thread keeps the generic "Composer" greeting header.
  const isOpenThread = hasMessages && Boolean(activeThreadTitle);

  const handleExport = () => {
    const text = messages.map((m) => `[${m.role}] ${m.text}`).join("\n\n");
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(activeThreadTitle ?? "conversation").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex h-full w-full flex-1 flex-col overflow-hidden">
      {/* Panel header — toggles the Threads list panel, spans the full main-panel width */}
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border px-3">
        <button
          type="button"
          onClick={onToggleThreadsPanel}
          aria-pressed={threadsPanelVisible}
          aria-label={threadsPanelVisible ? "Hide threads panel" : "Show threads panel"}
          title={threadsPanelVisible ? "Hide threads panel" : "Show threads panel"}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
        >
          <SidebarCollapseIcon className="h-4 w-4" />
        </button>
        {isOpenThread ? (
          <div className="flex-1 min-w-0 leading-tight">
            <h2 className="truncate text-sm font-semibold text-foreground">{activeThreadTitle}</h2>
            <p className="text-xs text-muted-foreground">{messages.length} messages</p>
          </div>
        ) : (
          <h2 className="flex-1 text-sm font-semibold text-foreground">Composer</h2>
        )}

        {isOpenThread && (
          <>
            <button
              type="button"
              onClick={handleExport}
              aria-label="Export conversation"
              title="Export conversation"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <Download className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onDeleteActiveThread}
              aria-label="Delete conversation"
              title="Delete conversation"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-red-500/10 hover:text-red-400"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </>
        )}

        {/* Only shown while the Threads panel is hidden — when it's visible, its own
            "New thread" button already covers this and a second one here is redundant. */}
        {!threadsPanelVisible && (
          <button
            type="button"
            onClick={onNewChat}
            aria-label="Start a new chat"
            title="Start a new chat"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col overflow-hidden">
      {hasMessages ? (
        <div className="flex w-full flex-1 flex-col gap-3 overflow-y-auto p-4">
          {messages.map((message) => (
            <div key={message.id} className="flex w-full justify-end">
              <div className="max-w-[70%] rounded-2xl bg-accent px-4 py-2 text-sm text-accent-foreground">
                {message.text}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex w-full flex-1 items-center justify-center p-4">
          <div className="flex flex-col items-center justify-center gap-6">
            {/* Glowing icon */}
            <div className="relative flex h-24 w-24 items-center justify-center">
              <div
                className="absolute animate-pulse rounded-full bg-primary/20 blur-xl"
                style={{ height: 178, width: 178 }}
              />
              <div
                className="relative z-10 flex h-24 w-24 items-center justify-center rounded-3xl border border-primary/40"
                style={{ background: "rgb(17,17,19)" }}
              >
                <ComposerIcon className="h-[68px] w-[68px] text-primary" />
              </div>
            </div>

            <div className="text-center">
              <h3 className="mb-2 text-xl font-medium text-foreground">
                Hey there, how can I help?
              </h3>
            </div>

            <div className="grid w-full max-w-lg grid-cols-2 gap-3">
              {SUGGESTION_CARDS.map((card) => {
                const Icon = card.icon;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => handleCardClick(card.prompt)}
                    className="flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-border bg-card p-4 text-center shadow-sm transition-colors hover:border-primary/30 hover:bg-accent"
                  >
                    <Icon className="h-6 w-6 text-primary" />
                    <span className="text-sm font-medium text-foreground">{card.title}</span>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {card.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Input bar */}
      <div className="relative w-full pb-2 pt-2">
        <div className="mx-auto max-w-3xl px-4">
          <div className="flex items-end gap-1 rounded-3xl border border-border bg-card p-1.5 shadow-sm">
            <button
              type="button"
              aria-label="Add attachment"
              onClick={handleAttachmentClick}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <Plus className="h-4 w-4" />
            </button>
            <div className="relative ml-1 flex min-w-0 flex-1 cursor-text items-end py-1.5">
              {!hasContent && (
                <span className="pointer-events-none absolute inset-x-0 bottom-1.5 truncate text-sm text-muted-foreground">
                  {PLACEHOLDER_TEXTS[placeholderIndex]}
                </span>
              )}
              <textarea
                ref={textareaRef}
                value={inputValue}
                onChange={(event) => setInputValue(event.target.value)}
                onKeyDown={handleKeyDown}
                rows={1}
                className="w-full resize-none bg-transparent text-sm text-foreground outline-none"
              />
            </div>
            <button
              type="button"
              aria-label="Send message"
              onClick={handleSend}
              disabled={!hasContent}
              className={cn(
                "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed",
                hasContent
                  ? "cursor-pointer bg-primary text-white"
                  : "bg-muted text-muted-foreground/60",
              )}
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
