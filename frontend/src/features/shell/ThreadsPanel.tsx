"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";

export type Thread = {
  id: string;
  title: string;
};

type ThreadsPanelProps = {
  onSelectThread?: (thread: Thread | null) => void;
};

export type ThreadsPanelHandle = {
  /** Renames the given thread to `title` — but only if it's still an untouched
   * "New thread N" placeholder, so a manual rename is never clobbered. Returns the
   * exact (possibly clipped) title that was applied, or `null` if the rename was
   * skipped — callers that mirror this title locally should use the returned value
   * rather than re-deriving the clip themselves, so the two can never drift apart. */
  renameThreadIfUnused: (threadId: string, title: string) => string | null;
  /** Deletes the given thread — same effect as clicking its trash icon in the list,
   * exposed so the Composer header's own delete button can trigger it directly. */
  deleteThread: (threadId: string) => void;
  /** Starts a fresh chat immediately: reuses an existing unused "New thread N" if one
   * exists, otherwise creates one — and selects it either way. Unlike the panel's own
   * "New thread" button (which deliberately never auto-selects), this is the quick-start
   * action for the Composer header's "+", which must work even while this panel is
   * hidden — so it both creates the thread and reports it as selected in one step. */
  startNewChat: () => void;
};

const MIN_PANEL_WIDTH = 220;
const MAX_PANEL_WIDTH = 480;
const DEFAULT_PANEL_WIDTH = 303;
const AUTO_TITLE_MAX_LENGTH = 60;
const PLACEHOLDER_TITLE_PATTERN = /^New thread \d+$/;

export const ThreadsPanel = forwardRef<ThreadsPanelHandle, ThreadsPanelProps>(function ThreadsPanel(
  { onSelectThread },
  ref,
) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const nextThreadNumberRef = useRef(1);

  // Holds the teardown for whichever drag is currently in progress (if any),
  // so an unmount mid-drag can still remove the global listeners.
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);

  const handleResizeMouseDown = (event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelWidth;
    setIsResizing(true);
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";

    const handleMove = (moveEvent: MouseEvent) => {
      const next = Math.min(
        MAX_PANEL_WIDTH,
        Math.max(MIN_PANEL_WIDTH, startWidth + (moveEvent.clientX - startX)),
      );
      setPanelWidth(next);
    };

    const handleUp = () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      activeResizeCleanupRef.current = null;
      setIsResizing(false);
    };

    activeResizeCleanupRef.current = handleUp;
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  // Safety net: if the component unmounts mid-drag, make sure no listeners
  // (or body style overrides) are left behind.
  useEffect(() => {
    return () => {
      activeResizeCleanupRef.current?.();
    };
  }, []);

  // An untouched "New thread N" entry already exists — block creating another
  // until it's been renamed/used (or deleted), so empty threads can't pile up.
  const hasUnusedNewThread = threads.some((t) => PLACEHOLDER_TITLE_PATTERN.test(t.title));

  const handleNewThread = () => {
    if (hasUnusedNewThread) return;
    const thread: Thread = {
      id: crypto.randomUUID(),
      title: `New thread ${nextThreadNumberRef.current}`,
    };
    nextThreadNumberRef.current += 1;
    setThreads((prev) => [thread, ...prev]);
  };

  const handleSelectThread = (thread: Thread) => {
    setSelectedId(thread.id);
    onSelectThread?.(thread);
  };

  const handleStartRename = (thread: Thread, event: React.MouseEvent) => {
    event.stopPropagation();
    setEditingId(thread.id);
    setEditingValue(thread.title);
  };

  const commitRename = (thread: Thread) => {
    // Guard against a native blur firing after Escape already cancelled this
    // edit (unmounting a focused input can re-trigger blur) — only commit if
    // we're still actually editing this thread.
    setEditingId((currentEditingId) => {
      if (currentEditingId !== thread.id) return currentEditingId;
      const trimmed = editingValue.trim();
      if (trimmed.length > 0) {
        setThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, title: trimmed } : t)));
      }
      return null;
    });
  };

  const cancelRename = () => {
    setEditingId(null);
  };

  const deleteThreadById = (threadId: string) => {
    setThreads((prev) => prev.filter((t) => t.id !== threadId));
    if (selectedId === threadId) {
      setSelectedId(null);
      // Deleting the active thread must also reset the Composer panel back to
      // a fresh chat, not just disappear from this list.
      onSelectThread?.(null);
    }
  };

  const handleDeleteThread = (thread: Thread, event: React.MouseEvent) => {
    event.stopPropagation();
    deleteThreadById(thread.id);
  };

  useImperativeHandle(ref, () => ({
    deleteThread: (threadId) => {
      deleteThreadById(threadId);
    },
    renameThreadIfUnused: (threadId, title) => {
      let appliedTitle: string | null = null;
      setThreads((prev) =>
        prev.map((t) => {
          if (t.id !== threadId || !PLACEHOLDER_TITLE_PATTERN.test(t.title)) return t;
          const clipped = title.length > AUTO_TITLE_MAX_LENGTH ? `${title.slice(0, AUTO_TITLE_MAX_LENGTH)}…` : title;
          appliedTitle = clipped;
          return { ...t, title: clipped };
        }),
      );
      return appliedTitle;
    },
    startNewChat: () => {
      const existingUnused = threads.find((t) => PLACEHOLDER_TITLE_PATTERN.test(t.title));
      if (existingUnused) {
        handleSelectThread(existingUnused);
        return;
      }
      const thread: Thread = {
        id: crypto.randomUUID(),
        title: `New thread ${nextThreadNumberRef.current}`,
      };
      nextThreadNumberRef.current += 1;
      setThreads((prev) => [thread, ...prev]);
      handleSelectThread(thread);
    },
  }));

  return (
    <div
      className="relative flex h-full shrink-0 flex-col overflow-hidden bg-background"
      style={{ width: panelWidth }}
    >
      {/* Header */}
      <div className="shrink-0 border-b border-border">
        <div className="sticky flex h-[52px] items-center justify-between px-3">
          <div className="flex items-baseline gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">Threads</h2>
            <span className="font-mono text-[11px] leading-none text-muted-foreground">{threads.length}</span>
          </div>
        </div>
      </div>

      {/* New thread button */}
      <div className="shrink-0 border-b border-border px-3 py-3">
        <button
          type="button"
          onClick={handleNewThread}
          disabled={hasUnusedNewThread}
          title={hasUnusedNewThread ? "Rename or use the existing new thread first" : undefined}
          className="flex h-8 w-full items-center justify-center rounded-md border border-border bg-card text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-card"
        >
          <Plus className="mr-2 h-4 w-4" />
          New thread
        </button>
      </div>

      {/* Thread list / empty state */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <div className="flex h-full min-h-0 flex-col">
          {threads.length === 0 ? (
            <div className="flex h-full w-full items-center justify-center">
              <p className="py-8 text-center text-sm font-normal text-muted-foreground">No threads yet</p>
            </div>
          ) : (
            threads.map((thread) => {
              const isEditing = editingId === thread.id;

              return (
                <div
                  key={thread.id}
                  onClick={() => !isEditing && handleSelectThread(thread)}
                  className={cn(
                    "group flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm text-foreground transition-colors",
                    selectedId === thread.id ? "bg-accent text-accent-foreground" : "hover:bg-muted",
                  )}
                >
                  {isEditing ? (
                    <input
                      type="text"
                      value={editingValue}
                      onChange={(event) => setEditingValue(event.target.value)}
                      onClick={(event) => event.stopPropagation()}
                      onBlur={() => commitRename(thread)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitRename(thread);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                      autoFocus
                      onFocus={(event) => event.target.select()}
                      className="min-w-0 flex-1 rounded bg-transparent text-sm text-foreground outline-none"
                    />
                  ) : (
                    <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                  )}

                  {!isEditing && (
                    <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        onClick={(event) => handleStartRename(thread, event)}
                        aria-label="Rename thread"
                        className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(event) => handleDeleteThread(thread, event)}
                        aria-label="Delete thread"
                        className="rounded p-0.5 text-white/40 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Resize handle — the line stays lit for the whole drag (via isResizing),
          not just while the cursor happens to be over the thin hit area. */}
      <div
        onMouseDown={handleResizeMouseDown}
        className="group absolute inset-y-0 right-0 z-20 w-3 cursor-ew-resize touch-none"
      >
        <div
          className={cn(
            "absolute inset-y-0 right-0 w-px transition-colors",
            isResizing ? "w-0.5 bg-primary" : "bg-border group-hover:bg-muted-foreground/60",
          )}
        />
      </div>
    </div>
  );
});
