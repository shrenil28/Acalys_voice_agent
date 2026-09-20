"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AudioWaveform,
  Building2,
  FlaskConical,
  Folder,
  Play,
  Search,
  TriangleAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ComposerIcon,
  AssistantsIcon,
  SquadsIcon,
  ToolsIcon,
  PhoneNumbersIcon,
  OutboundIcon,
  EvalsIcon,
  LogsIcon,
  BoardsIcon,
  StructuredOutputsIcon,
  MetricsIcon,
  ApiKeysIcon,
  IntegrationsIcon,
} from "@/components/dashboard/icons";
import { isUnbackedRoute } from "@/lib/unbacked-routes";

export type CommandItem = {
  id: string;
  label: string;
  category?: string;
  section: "Actions" | "Recent" | "All Pages";
  href?: string;
  action?: () => void;
  shortcut?: string;
  icon: React.ComponentType<{ className?: string }>;
};

const COMMAND_ITEMS: CommandItem[] = [
  // Actions
  {
    id: "action-switch-org",
    label: "Switch Organization",
    section: "Actions",
    shortcut: "Ctrl O",
    icon: Building2,
    href: "/settings/organization",
  },
  // Recent
  {
    id: "recent-squads",
    label: "Squads",
    category: "Build",
    section: "Recent",
    href: "/squads",
    icon: SquadsIcon,
  },
  // All Pages - Build
  {
    id: "page-composer",
    label: "Composer",
    category: "Acalys Labs",
    section: "All Pages",
    href: "/",
    icon: ComposerIcon,
  },
  {
    id: "page-assistants",
    label: "Assistants",
    category: "Build",
    section: "All Pages",
    href: "/assistants",
    icon: AssistantsIcon,
  },
  {
    id: "page-squads",
    label: "Squads",
    category: "Build",
    section: "All Pages",
    href: "/squads",
    icon: SquadsIcon,
  },
  {
    id: "page-tools",
    label: "Tools",
    category: "Build",
    section: "All Pages",
    href: "/tools",
    icon: ToolsIcon,
  },
  {
    id: "page-phone-numbers",
    label: "Phone Numbers",
    category: "Build",
    section: "All Pages",
    href: "/phone-numbers",
    icon: PhoneNumbersIcon,
  },
  {
    id: "page-voice-library",
    label: "Voice Library",
    category: "Build",
    section: "All Pages",
    href: "/voice-library",
    icon: AudioWaveform,
  },
  {
    id: "page-campaigns",
    label: "Campaigns",
    category: "Build",
    section: "All Pages",
    href: "/campaigns",
    icon: OutboundIcon,
  },
  {
    id: "page-files",
    label: "Files",
    category: "Build",
    section: "All Pages",
    href: "/files",
    icon: Folder,
  },
  // All Pages - Test
  {
    id: "page-evals",
    label: "Evals",
    category: "Test",
    section: "All Pages",
    href: "/evals",
    icon: EvalsIcon,
  },
  {
    id: "page-suites",
    label: "Suites",
    category: "Simulations",
    section: "All Pages",
    href: "/simulations/suites",
    icon: FlaskConical,
  },
  {
    id: "page-runs",
    label: "Runs",
    category: "Simulations",
    section: "All Pages",
    href: "/simulations/runs",
    icon: Play,
  },
  // All Pages - Observe & Logs Subtabs
  {
    id: "page-logs",
    label: "Logs",
    category: "Observe",
    section: "All Pages",
    href: "/logs",
    icon: LogsIcon,
  },
  {
    id: "subtab-calls-logs",
    label: "Calls",
    category: "Logs",
    section: "All Pages",
    href: "/logs?tab=Calls",
    icon: LogsIcon,
  },
  {
    id: "subtab-chat-logs",
    label: "Chat",
    category: "Logs",
    section: "All Pages",
    href: "/logs?tab=Chat",
    icon: LogsIcon,
  },
  {
    id: "subtab-sessions-logs",
    label: "Sessions",
    category: "Logs",
    section: "All Pages",
    href: "/logs?tab=Sessions",
    icon: LogsIcon,
  },
  {
    id: "subtab-webhooks-logs",
    label: "Webhooks",
    category: "Logs",
    section: "All Pages",
    href: "/logs?tab=Webhooks",
    icon: LogsIcon,
  },
  {
    id: "subtab-api-logs",
    label: "API",
    category: "Logs",
    section: "All Pages",
    href: "/logs?tab=API",
    icon: LogsIcon,
  },
  {
    id: "page-boards",
    label: "Boards",
    category: "Observe",
    section: "All Pages",
    href: "/reporting/boards",
    icon: BoardsIcon,
  },
  {
    id: "page-structured-outputs",
    label: "Structured Outputs",
    category: "Observe",
    section: "All Pages",
    href: "/structured-outputs",
    icon: StructuredOutputsIcon,
  },
  {
    id: "page-monitoring",
    label: "Monitoring",
    category: "Observe",
    section: "All Pages",
    href: "/monitoring/issues",
    icon: TriangleAlert,
  },
  {
    id: "subtab-issues-monitoring",
    label: "Issues",
    category: "Monitoring",
    section: "All Pages",
    href: "/monitoring/issues",
    icon: TriangleAlert,
  },
  {
    id: "subtab-monitors-monitoring",
    label: "Monitors",
    category: "Monitoring",
    section: "All Pages",
    href: "/monitoring/monitors",
    icon: TriangleAlert,
  },
  {
    id: "subtab-notifiers-monitoring",
    label: "Notifiers",
    category: "Monitoring",
    section: "All Pages",
    href: "/monitoring/notifiers",
    icon: TriangleAlert,
  },
  {
    id: "page-metrics",
    label: "Metrics",
    category: "Observe",
    section: "All Pages",
    href: "/metrics",
    icon: MetricsIcon,
  },
  // All Pages - Manage & Settings Subtabs
  {
    id: "page-api-keys",
    label: "API Keys",
    category: "Manage",
    section: "All Pages",
    href: "/org/api-keys",
    icon: ApiKeysIcon,
  },
  {
    id: "page-integrations",
    label: "Integrations",
    category: "Manage",
    section: "All Pages",
    href: "/settings/integrations",
    icon: IntegrationsIcon,
  },
  {
    id: "subtab-profile-settings",
    label: "Profile",
    category: "Settings",
    section: "All Pages",
    href: "/settings/profile",
    icon: Building2,
  },
  {
    id: "subtab-organization-settings",
    label: "Organization",
    category: "Settings",
    section: "All Pages",
    href: "/settings/organization",
    icon: Building2,
  },
  {
    id: "subtab-members-settings",
    label: "Members",
    category: "Settings",
    section: "All Pages",
    href: "/settings/members",
    icon: Building2,
  },
  {
    id: "subtab-billing-settings",
    label: "Billing",
    category: "Settings",
    section: "All Pages",
    href: "/settings/billing",
    icon: Building2,
  },
  {
    id: "subtab-security-settings",
    label: "Security",
    category: "Settings",
    section: "All Pages",
    href: "/settings/security",
    icon: Building2,
  },
];

type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Filter items based on query
  const filteredItems = COMMAND_ITEMS.filter((item) => {
    // A screen with no server domain yet is not offered (production readiness R5).
    if (item.href && isUnbackedRoute(item.href)) return false;
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      item.label.toLowerCase().includes(q) ||
      (item.category && item.category.toLowerCase().includes(q)) ||
      item.section.toLowerCase().includes(q)
    );
  });

  // Reset active index when query or open status changes
  useEffect(() => {
    queueMicrotask(() => {
      setActiveIndex(0);
      if (!open) {
        setQuery("");
      }
    });
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [query, open]);

  // Global keydown handler for Cmd+K / Ctrl+K
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        onOpenChange(false);
      } else if ((e.ctrlKey && e.key.toLowerCase() === "o") || (e.metaKey && e.key.toLowerCase() === "o")) {
        if (open) {
          e.preventDefault();
          onOpenChange(false);
          router.push("/settings/organization");
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [open, onOpenChange, router]);

  if (!open) return null;

  const handleSelect = (item: CommandItem) => {
    onOpenChange(false);
    if (item.action) {
      item.action();
    } else if (item.href) {
      router.push(item.href);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % Math.max(1, filteredItems.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filteredItems.length) % Math.max(1, filteredItems.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (filteredItems[activeIndex]) {
        handleSelect(filteredItems[activeIndex]);
      }
    }
  };

  // Group items by section
  const sections = ["Actions", "Recent", "All Pages"] as const;

  return (
    <div className="fixed inset-0 z-[200] flex items-start justify-center pt-[15vh] px-4">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-sm transition-opacity"
        onClick={() => onOpenChange(false)}
      />

      {/* Modal Container */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search pages"
        className="relative z-10 w-full max-w-[680px] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl transition-all"
        onKeyDown={handleKeyDown}
      >
        {/* Search Input Bar */}
        <div className="flex h-14 items-center border-b border-border px-4">
          <Search className="mr-3 h-5 w-5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search pages..."
            className="flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground outline-none"
          />
        </div>

        {/* Results List */}
        <div ref={listRef} className="max-h-[480px] overflow-y-auto p-2 scrollbar-thin scrollbar-thumb-zinc-800">
          {filteredItems.length === 0 ? (
            <div className="py-8 text-center text-sm text-zinc-500">No results found.</div>
          ) : (
            sections.map((sectionName) => {
              const sectionItems = filteredItems.filter((i) => i.section === sectionName);
              if (sectionItems.length === 0) return null;

              return (
                <div key={sectionName} className="mb-2 last:mb-0">
                  <div className="px-3 py-1.5 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                    {sectionName}
                  </div>
                  {sectionItems.map((item) => {
                    const globalIndex = filteredItems.findIndex((i) => i.id === item.id);
                    const isActive = globalIndex === activeIndex;
                    const Icon = item.icon;

                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleSelect(item)}
                        onMouseEnter={() => setActiveIndex(globalIndex)}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-left text-sm transition-colors",
                          isActive
                            ? "bg-accent text-accent-foreground"
                            : "text-foreground hover:bg-muted"
                        )}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                          <span className="font-medium text-foreground truncate">{item.label}</span>
                          {item.category && (
                            <span className="text-zinc-500 text-xs"> — {item.category}</span>
                          )}
                        </div>

                        {item.shortcut && (
                          <div className="flex items-center gap-1 shrink-0">
                            {item.shortcut.split(" ").map((key, idx) => (
                              <kbd
                                key={idx}
                                className="inline-flex h-5 items-center justify-center rounded border border-zinc-700 bg-zinc-800/60 px-1.5 text-[10px] font-medium text-zinc-400"
                              >
                                {key}
                              </kbd>
                            ))}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex h-9 items-center justify-between border-t border-zinc-800/80 bg-zinc-900/40 px-4 text-[11px] text-zinc-500">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1">
              <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 text-[9px]">
                ↑
              </kbd>
              <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 text-[9px]">
                ↓
              </kbd>{" "}
              to navigate
            </span>
            <span className="flex items-center gap-1">
              <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 text-[9px]">
                ↵
              </kbd>{" "}
              to select
            </span>
            <span className="flex items-center gap-1">
              <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 text-[9px]">
                Ctrl
              </kbd>
              <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 text-[9px]">
                O
              </kbd>{" "}
              Switch Organizations
            </span>
          </div>
          <div>{filteredItems.length} results</div>
        </div>
      </div>
    </div>
  );
}
