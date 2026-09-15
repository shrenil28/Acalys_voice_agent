"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { OrgMenu } from "./OrgMenu";
import { AudioWaveform, Bell, DollarSign, FlaskConical, Folder, Gauge, Play, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ComposerIcon,
  AssistantsIcon,
  SquadsIcon,
  ToolsIcon,
  PhoneNumbersIcon,
  OutboundIcon,
  ResourcesIcon,
  EvalsIcon,
  SimulationsIcon,
  LogsIcon,
  BoardsIcon,
  StructuredOutputsIcon,
  MonitoringIcon,
  MetricsIcon,
  ApiKeysIcon,
  IntegrationsIcon,
  SidebarCollapseIcon,
  ChevronRightIcon,
  BuyCreditsIcon,
  SearchIcon,
} from "@/components/dashboard/icons";
import { isUnbackedRoute } from "@/lib/unbacked-routes";

type NavItem = {
  label: string;
  href?: string;
  icon: (props: { className?: string }) => React.ReactElement;
  /** Expandable rows open their children in a flyout beside the sidebar. */
  children?: {
    label: string;
    href: string;
    icon: React.ComponentType<{ className?: string }>;
  }[];
};

type NavGroup = {
  label: string;
  items: NavItem[];
};

const NAV_GROUPS: NavGroup[] = [
  { label: "ACALYS LABS", items: [{ label: "Composer", href: "/", icon: ComposerIcon }] },
  {
    label: "BUILD",
    items: [
      { label: "Assistants", href: "/assistants", icon: AssistantsIcon },
      { label: "Squads", href: "/squads", icon: SquadsIcon },
      { label: "Tools", href: "/tools", icon: ToolsIcon },
      { label: "Phone Numbers", href: "/phone-numbers", icon: PhoneNumbersIcon },
      { label: "Outbound", href: "/campaigns", icon: OutboundIcon },
      {
        label: "Resources",
        icon: ResourcesIcon,
        children: [
          { label: "Voice Library", href: "/voice-library", icon: AudioWaveform },
          { label: "Files", href: "/files", icon: Folder },
        ],
      },
    ],
  },
  {
    label: "TEST",
    items: [
      { label: "Evals", href: "/evals", icon: EvalsIcon },
      {
        label: "Simulations",
        icon: SimulationsIcon,
        children: [
          { label: "Suites", href: "/simulations/suites", icon: FlaskConical },
          { label: "Runs", href: "/simulations/runs", icon: Play },
        ],
      },
    ],
  },
  {
    label: "OBSERVE",
    items: [
      { label: "Logs", href: "/logs", icon: LogsIcon },
      { label: "Boards", href: "/reporting/boards", icon: BoardsIcon },
      { label: "Structured Outputs", href: "/structured-outputs", icon: StructuredOutputsIcon },
      {
        label: "Monitoring",
        icon: MonitoringIcon,
        children: [
          { label: "Issues", href: "/monitoring/issues", icon: TriangleAlert },
          { label: "Monitors", href: "/monitoring/monitors", icon: Gauge },
          { label: "Notifiers", href: "/monitoring/notifiers", icon: Bell },
        ],
      },
      { label: "Metrics", href: "/metrics", icon: MetricsIcon },
    ],
  },
  {
    label: "MANAGE",
    items: [
      { label: "API Keys", href: "/org/api-keys", icon: ApiKeysIcon },
      { label: "Integrations", href: "/settings/integrations", icon: IntegrationsIcon },
    ],
  },
];

/**
 * Navigation without screens that have no server domain yet (production readiness R5). A flyout whose
 * children are all hidden disappears, and so does a group left with nothing in it.
 */
const VISIBLE_NAV_GROUPS: NavGroup[] = NAV_GROUPS
  .map((group) => ({
    ...group,
    items: group.items
      .map((item) => (item.children ? { ...item, children: item.children.filter((child) => !isUnbackedRoute(child.href)) } : item))
      .filter((item) => (item.children ? item.children.length > 0 : !isUnbackedRoute(item.href ?? ""))),
  }))
  .filter((group) => group.items.length > 0);

type SidebarProps = {
  onOpenSearch?: () => void;
};

export function Sidebar({ onOpenSearch }: SidebarProps) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = localStorage.getItem("acalys_sidebar_collapsed");
        if (saved !== null) return saved === "true";
      } catch {}
    }
    return false;
  });
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    // Enable smooth width transition after initial render paint to prevent refresh jump
    const timer = setTimeout(() => {
      setMounted(true);
    }, 100);
    return () => clearTimeout(timer);
  }, []);

  const updateCollapsed = (nextState: boolean) => {
    setCollapsed(nextState);
    try {
      localStorage.setItem("acalys_sidebar_collapsed", String(nextState));
    } catch {}
  };

  // The open submenu, anchored to the row the pointer is on.
  const [flyout, setFlyout] = useState<{ label: string; top: number } | null>(null);
  const closeTimer = useRef<number | null>(null);

  /** Keeps the flyout up while the pointer travels from row to panel. */
  const holdFlyout = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  };
  const releaseFlyout = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setFlyout(null), 120);
  };
  const [tip, setTip] = useState<{ label: string; top: number } | null>(null);

  /**
   * Hover handlers for the collapsed rail. The tooltip renders fixed at the
   * document level because the rail's own containers clip overflow.
   */
  const railTip = (label: string) =>
    collapsed
      ? {
          // The rail hides its labels, so the name has to come from aria.
          "aria-label": label,
          onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setTip({ label, top: rect.top + rect.height / 2 });
          },
          onMouseLeave: () => setTip(null),
        }
      : {};

  return (
    <div
      className={cn(
        "sidebar-container relative flex border-r border-border bg-background",
        mounted && "transition-[width] duration-200",
        collapsed ? "w-[60px]" : "w-[250px]",
      )}
    >
      <div className="relative flex h-full w-full flex-col overflow-hidden pt-1 px-2 pb-2">
        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Header */}
          {collapsed ? (
            <div className="sidebar-header-container relative flex flex-col items-center gap-1.5 my-2 w-full px-1">
              <button
                type="button"
                onClick={() => {
                  setTip(null);
                  updateCollapsed(false);
                }}
                {...railTip("Expand sidebar")}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-foreground transition-colors hover:bg-white/5"
              >
                <SidebarCollapseIcon className="h-5 w-5 rotate-180 text-white/70 hover:text-white" />
              </button>
              <Link href="/" className="flex h-8 w-8 items-center justify-center rounded-md cursor-pointer outline-none hover:bg-white/5" aria-label="Acalys">
                <svg viewBox="0 0 42 30" fill="none" className="h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg">
                  <path d="M17.991 13.3003C19.9899 14.3249 22.2635 13.8021 23.7115 12.085C24.6463 10.9766 25.6349 9.72209 26.4033 8.72661C27.2776 7.5939 28.6218 6.91621 30.0527 6.91621C31.8981 6.91621 33.5583 8.0378 34.247 9.74984L40.7472 25.9075C40.8324 26.1191 40.5913 26.3169 40.4058 26.1842C38.4595 24.792 32.4514 20.5834 27.8852 18.3424C25.9284 17.3821 23.7205 17.843 22.3329 19.5241C21.1115 21.0039 19.7728 22.8217 18.7967 24.1851C17.9031 25.4335 16.4702 26.1908 14.9349 26.1908C13.0362 26.1908 11.3285 25.0356 10.6219 23.2733L2.08266 1.97308C1.9923 1.74768 2.27041 1.54656 2.45013 1.70987C4.78158 3.82846 12.1033 10.2823 17.991 13.3003Z" fill="#FFFFFF"/>
                </svg>
              </Link>
            </div>
          ) : (
            <div className="sidebar-header-container relative flex my-2 items-center justify-between px-1">
              <Link href="/" className="sidebar-logo-link flex items-center gap-2 cursor-pointer outline-none" aria-label="Acalys">
                <span className="relative block h-7 w-[125px]">
                  <Image
                    src="/brand/logo-acalys.svg"
                    alt="Acalys AI"
                    fill
                    className="object-contain filter drop-shadow-[0_0_12px_rgba(255,255,255,0.15)]"
                    priority
                  />
                </span>
              </Link>
              <button
                type="button"
                onClick={() => updateCollapsed(true)}
                aria-label="Collapse sidebar"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-foreground transition-colors hover:bg-white/5"
                title="Collapse sidebar"
              >
                <SidebarCollapseIcon className="h-5 w-5 text-white/70 hover:text-white" />
              </button>
            </div>
          )}

          {collapsed ? (
            <>
              {/* Org avatar & popover menu */}
              <div className="mx-auto flex w-full items-center justify-center">
                <OrgMenu collapsed={true} onOpenSearch={onOpenSearch} />
              </div>

              {/* Search — icon-only, persists collapsed */}
              <button
                type="button"
                onClick={() => {
                  setTip(null);
                  onOpenSearch?.();
                }}
                {...railTip("Search")}
                className="mx-auto mb-2 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/5"
              >
                <SearchIcon className="h-4 w-4" />
              </button>
            </>
          ) : (
            <>
              {/* Org switcher & popover menu */}
              <div className="w-full">
                <OrgMenu collapsed={false} onOpenSearch={onOpenSearch} />
              </div>

              {/* Search */}
              <div className="w-full">
                <button
                  type="button"
                  onClick={() => onOpenSearch?.()}
                  className="group mb-2 flex h-8 w-full cursor-pointer select-none items-center rounded-md border border-border text-left text-zinc-400 transition-colors hover:bg-white/5"
                >
                  <SearchIcon className="ml-2 h-4 w-4 shrink-0" />
                  <span className="flex-1 pl-2 text-sm">Search</span>
                  <span className="mr-2 hidden items-center gap-1 sm:inline-flex">
                    <kbd className="inline-flex aspect-square min-w-5 items-center justify-center rounded-md text-[11px] font-medium text-white/60">
                      ⌘
                    </kbd>
                    <kbd className="inline-flex aspect-square min-w-5 items-center justify-center rounded-md text-[11px] font-medium text-white/60">
                      K
                    </kbd>
                  </span>
                </button>
              </div>
            </>
          )}

          {/* Nav */}
          <nav className="sidebar-scroll-fade hide-scrollbar mt-2 flex-1 overflow-auto">
            {VISIBLE_NAV_GROUPS.map((group) => (
              <div key={group.label} className="relative flex flex-col">
                {!collapsed && (
                  <div className="sidebar-section-header mt-4 inline-flex w-full items-center gap-1 pl-1.5 first:mt-0">
                    <span className="text-xs font-medium text-white/50">{group.label}</span>
                  </div>
                )}
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = item.href === pathname;

                  const rowClasses = cn(
                    "sidebar-item group my-[1px] flex min-h-[30px] w-full select-none items-center gap-2 rounded-[6px] px-1 py-0.5 outline-none transition-colors",
                    active ? "bg-primary/10" : "hover:bg-white/5",
                    collapsed && "justify-center",
                  );

                  const inner = (
                    <>
                      <div className="relative flex items-center rounded-md p-0.5">
                        <Icon
                          className={cn(
                            "h-4 w-4 shrink-0",
                            active ? "fill-primary" : "text-white/70 group-hover:fill-primary",
                          )}
                        />
                      </div>
                      {!collapsed && <span className="flex-1 truncate text-sm text-white">{item.label}</span>}
                      {!collapsed && item.children && (
                        <ChevronRightIcon
                          className={cn(
                            "mr-1 h-3.5 w-3.5 shrink-0 text-white/40 transition-transform",
                            flyout?.label === item.label && "rotate-90",
                          )}
                        />
                      )}
                    </>
                  );

                  if (item.children) {
                    const openFlyout = (el: HTMLElement) => {
                      holdFlyout();
                      setTip(null);
                      setFlyout({ label: item.label, top: el.getBoundingClientRect().top - 8 });
                    };

                    return (
                      <button
                        key={item.label}
                        type="button"
                        aria-label={collapsed ? item.label : undefined}
                        aria-haspopup="menu"
                        aria-expanded={flyout?.label === item.label}
                        onMouseEnter={(e) => openFlyout(e.currentTarget)}
                        onMouseLeave={releaseFlyout}
                        onClick={(e) => openFlyout(e.currentTarget)}
                        className={cn(rowClasses, "cursor-pointer text-left")}
                      >
                        {inner}
                      </button>
                    );
                  }

                  return (
                    <Link key={item.label} href={item.href!} {...railTip(item.label)}>
                      <div className={rowClasses}>{inner}</div>
                    </Link>
                  );
                })}
              </div>
            ))}
          </nav>
        </div>

        {/* Footer: PAYG credits card */}
        {!collapsed ? (
          <div className="relative flex flex-col items-center gap-y-3">
            <div className="relative w-full">
              <div className="w-full cursor-pointer rounded-md border border-border/50 bg-background/50 p-2">
                <div className="mb-3 flex items-center justify-between">
                  <span className="rounded-sm bg-white/10 px-2 py-1 text-xs font-medium text-white/90">PAYG</span>
                  <span className="text-sm font-medium text-white/90">
                    10<span className="ml-1 text-xs text-white/50">Credits</span>
                  </span>
                </div>
                <button
                  type="button"
                  className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-white/5 text-xs font-medium text-white transition-colors hover:bg-white/10"
                >
                  <BuyCreditsIcon className="h-4 w-4 text-primary" />
                  Buy Credits
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-auto flex shrink-0 flex-col items-center gap-2 pt-2">
            <button
              type="button"
              {...railTip("Buy Credits")}
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-white/5 hover:text-white"
            >
              <DollarSign className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {flyout ? (
        <div
          role="menu"
          onMouseEnter={holdFlyout}
          onMouseLeave={releaseFlyout}
          style={{ top: flyout.top, left: collapsed ? 68 : 258 }}
          className="fixed z-[100] w-[220px] rounded-lg border border-zinc-700 bg-zinc-800 py-2 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
        >
          {VISIBLE_NAV_GROUPS.flatMap((g) => g.items)
            .find((i) => i.label === flyout.label)
            ?.children?.map((child) => {
              const ChildIcon = child.icon;
              return (
                <Link
                  key={child.label}
                  href={child.href}
                  role="menuitem"
                  onClick={() => setFlyout(null)}
                  className="flex items-center gap-2.5 px-3 py-2 text-sm text-white transition-colors hover:bg-zinc-700"
                >
                  <ChildIcon className="h-4 w-4 shrink-0 text-white/70" />
                  {child.label}
                </Link>
              );
            })}
        </div>
      ) : null}

      {collapsed && tip ? (
        <div
          role="tooltip"
          style={{ top: tip.top }}
          className="pointer-events-none fixed left-[68px] z-[100] -translate-y-1/2 whitespace-nowrap rounded-md border border-zinc-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-white shadow-xl"
        >
          {tip.label}
        </div>
      ) : null}
    </div>
  );
}
