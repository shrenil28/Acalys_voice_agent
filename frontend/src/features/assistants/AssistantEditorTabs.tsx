"use client";

import { useState } from "react";
import Image from "next/image";
import { cn } from "@/lib/utils";

const ICONS_BASE = "/assets/assistants/icons";

/**
 * The tab ids, as a value rather than only a type, so the URL can be validated against the
 * same list the tab strip renders. A separate literal list would be free to drift.
 */
export const ASSISTANT_EDITOR_TAB_IDS = ["assistant", "logs", "tools", "analysis", "advanced"] as const;

export type AssistantEditorTabId = (typeof ASSISTANT_EDITOR_TAB_IDS)[number];

type TabDefinition = { id: AssistantEditorTabId; label: string; icon: string };

const TABS: TabDefinition[] = [
  { id: "assistant", label: "Assistant", icon: `${ICONS_BASE}/icon-41.svg` },
  { id: "logs", label: "Logs", icon: `${ICONS_BASE}/icon-42.svg` },
  { id: "tools", label: "Tools", icon: `${ICONS_BASE}/icon-43.svg` },
  { id: "analysis", label: "Analysis", icon: `${ICONS_BASE}/icon-44.svg` },
  { id: "advanced", label: "Advanced", icon: `${ICONS_BASE}/icon-45.svg` },
];

type AssistantEditorTabsProps = {
  activeTab: AssistantEditorTabId;
  onTabChange: (tab: AssistantEditorTabId) => void;
};

export function AssistantEditorTabs({ activeTab, onTabChange }: AssistantEditorTabsProps) {
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  return (
    <div className="box-border">
      <div className="items-center bg-card box-border gap-x-1 flex min-w-[auto] gap-y-1 border-border pr-4 border-b border-solid">
        <div className="box-border basis-[0%] grow relative overflow-hidden">
          <div role="tablist" aria-label="Tabs" className="box-border overflow-auto">
            <div className="items-end box-border flex relative w-max px-4">
              {TABS.map((tab) => {
                const isActive = tab.id === activeTab;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    title={tab.label}
                    aria-selected={isActive}
                    onClick={() => onTabChange(tab.id)}
                    className={cn(
                      "items-center bg-transparent gap-x-2 flex shrink-0 text-sm font-medium leading-5 min-w-[auto] relative text-center mr-4 px-0 py-2.5 cursor-pointer",
                      isActive
                        ? "text-teal-500 after:accent-auto after:bg-teal-500 after:box-border after:text-teal-500 after:block after:text-sm after:font-medium after:h-0.5 after:tracking-[normal] after:leading-5 after:absolute after:text-center after:rounded-full after:bottom-0 after:inset-x-0 after:font-inter"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Image src={tab.icon} alt="" width={16} height={16} className="box-border h-4 w-4" />
                    <span className="box-border block min-w-[auto] text-nowrap">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="items-center box-border flex shrink-0 min-w-[auto] w-fit overflow-hidden">
          {isSearchOpen ? (
            <input
              type="text"
              aria-label="Search..."
              placeholder="Search..."
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setSearchQuery("");
                  setIsSearchOpen(false);
                }
              }}
              onBlur={() => {
                if (searchQuery.trim().length === 0) setIsSearchOpen(false);
              }}
              autoFocus
              className="h-8 w-40 rounded-md border border-border bg-background px-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
            />
          ) : (
            <button
              type="button"
              aria-label="Search..."
              title="Search..."
              onClick={() => setIsSearchOpen(true)}
              className="items-center bg-transparent text-muted-foreground flex text-sm font-medium h-8 justify-center leading-5 min-w-[auto] text-center text-nowrap w-8 p-0 rounded-md hover:bg-accent hover:text-accent-foreground cursor-pointer"
            >
              <Image src={`${ICONS_BASE}/icon-48.svg`} alt="" width={16} height={16} className="box-border h-4 text-nowrap w-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
