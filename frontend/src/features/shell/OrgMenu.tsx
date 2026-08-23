"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Loader2,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Settings,
  Sun,
  User,
  X,
} from "lucide-react";
import { ChevronUpDownIcon } from "@/components/dashboard/icons";
import { useAuth } from "@/features/auth/AuthProvider";
import type { OrganizationMembershipSummary } from "@/lib/api/auth";
import { cn } from "@/lib/utils";
import {
  applyThemePreference,
  readThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./theme";

type OrgMenuProps = {
  collapsed?: boolean;
  onOpenSearch?: () => void;
};

function orgInitial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "A";
}

export function OrgMenu({ collapsed = false }: OrgMenuProps) {
  const router = useRouter();
  const auth = useAuth();
  const activeOrg = auth.session!.organization;
  const organizations = auth.session!.organizations;
  const [open, setOpen] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [activeTheme, setActiveTheme] = useState<ThemePreference>("dark");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState({ top: 48, left: 12 });

  const selectTheme = (theme: ThemePreference) => {
    setActiveTheme(theme);
    saveThemePreference(theme);
    applyThemePreference(theme);
  };

  useEffect(() => {
    const saved = readThemePreference();
    setActiveTheme(saved);
    applyThemePreference(saved);
  }, []);

  useEffect(() => {
    if (activeTheme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const syncSystemTheme = () => applyThemePreference("system", document.documentElement, media.matches);
    media.addEventListener("change", syncSystemTheme);
    return () => media.removeEventListener("change", syncSystemTheme);
  }, [activeTheme]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
        setIsHovered(false);
        setIsPinned(false);
      }
    };
    if (open) document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  const showOrgFlyout = isHovered || isPinned;

  const toggleOpen = () => {
    if (!open && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      setCoords({ top: rect.bottom + 6, left: rect.left });
    }
    setOpen((value) => !value);
    setActionError(null);
    setIsHovered(false);
    setIsPinned(false);
  };

  async function handleSelectOrg(org: OrganizationMembershipSummary) {
    if (org.id === activeOrg.id || switchingOrgId) return;
    setSwitchingOrgId(org.id);
    setActionError(null);
    try {
      await auth.switchOrganization(org.id);
      setOpen(false);
      setIsHovered(false);
      setIsPinned(false);
      router.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Unable to switch organization.");
    } finally {
      setSwitchingOrgId(null);
    }
  }

  async function handleCreateOrg(e: React.FormEvent) {
    e.preventDefault();
    if (!newOrgName.trim() || creatingOrg) return;
    setCreatingOrg(true);
    setActionError(null);
    try {
      await auth.createOrganization(newOrgName.trim());
      setShowCreateModal(false);
      setNewOrgName("");
      setOpen(false);
      setIsHovered(false);
      setIsPinned(false);
      router.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Unable to create organization.");
    } finally {
      setCreatingOrg(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setActionError(null);
    try {
      await auth.logout();
      router.replace("/login");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Unable to sign out.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="relative w-full">
      {collapsed ? (
        <button
          ref={triggerRef}
          type="button"
          onClick={toggleOpen}
          title={activeOrg.name}
          className="mx-auto flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-white/5"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-primary/10 text-xs font-bold text-primary">
            {orgInitial(activeOrg.name)}
          </span>
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={toggleOpen}
          className="flex h-8 w-full cursor-pointer select-none items-center rounded-md px-1 text-sm font-medium text-foreground transition-colors hover:bg-white/5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-primary/10">
              <span className="text-xs font-bold text-primary">{orgInitial(activeOrg.name)}</span>
            </div>
            <div className="sidebar-org-name min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-left text-white/90">
              {activeOrg.name}
            </div>
          </div>
          <ChevronUpDownIcon className="mr-1 h-3.5 w-3.5 shrink-0 text-white/60" />
        </button>
      )}

      {open ? (
        <div
          ref={menuRef}
          style={{ top: coords.top, left: coords.left }}
          className="fixed z-[250] w-64 rounded-xl border border-border bg-popover p-1.5 text-sm text-popover-foreground shadow-2xl backdrop-blur-md animate-in fade-in zoom-in-95 duration-150"
        >
          <div className="flex flex-col gap-0.5">
            <div
              className="relative w-full"
              onMouseEnter={() => setIsHovered(true)}
              onMouseLeave={() => setIsHovered(false)}
            >
              <button
                type="button"
                onClick={() => setIsPinned((value) => !value)}
                className={cn(
                  "flex w-full items-center justify-between rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800/60 hover:text-white",
                  showOrgFlyout && "bg-zinc-800/80 text-white",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <ArrowLeftRight className="h-4 w-4 shrink-0 text-zinc-400" />
                  <span>Switch organization</span>
                </div>
                <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
              </button>

              {showOrgFlyout ? (
                <div className="absolute left-full top-0 ml-1.5 w-64 rounded-xl border border-border bg-popover p-1.5 text-sm text-popover-foreground shadow-2xl backdrop-blur-md animate-in fade-in zoom-in-95 duration-150">
                  <div className="border-b border-zinc-800 px-2.5 py-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    Organizations
                  </div>
                  <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto py-1">
                    {organizations.map((org) => {
                      const selected = org.id === activeOrg.id;
                      const switching = switchingOrgId === org.id;
                      return (
                        <button
                          key={org.id}
                          type="button"
                          disabled={Boolean(switchingOrgId)}
                          onClick={() => void handleSelectOrg(org)}
                          className={cn(
                            "flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-sm transition-colors disabled:opacity-60",
                            selected ? "bg-zinc-800/80 font-medium text-white" : "text-zinc-300 hover:bg-zinc-800/60 hover:text-white",
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-primary/10 text-xs font-bold text-primary">
                              {orgInitial(org.name)}
                            </div>
                            <div className="min-w-0">
                              <div className="truncate">{org.name}</div>
                              <div className="text-[10px] capitalize text-zinc-600">{org.role}</div>
                            </div>
                          </div>
                          {switching ? <Loader2 className="h-4 w-4 animate-spin text-teal-400" /> : selected ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
                        </button>
                      );
                    })}
                  </div>

                  <div className="my-1 border-t border-zinc-800" />
                  <button
                    type="button"
                    onClick={() => {
                      setShowCreateModal(true);
                      setOpen(false);
                      setIsHovered(false);
                      setIsPinned(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-teal-400 transition-colors hover:bg-zinc-800/60 hover:text-teal-300"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span>Create Organization</span>
                  </button>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => { setOpen(false); router.push("/settings/profile"); }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800/60 hover:text-white"
            >
              <User className="h-4 w-4 shrink-0 text-zinc-400" />
              <span>Account settings</span>
            </button>

            <button
              type="button"
              onClick={() => { setOpen(false); router.push("/settings/integrations"); }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800/60 hover:text-white"
            >
              <Settings className="h-4 w-4 shrink-0 text-zinc-400" />
              <span>Settings</span>
            </button>

            <button
              type="button"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800/60 hover:text-white disabled:opacity-60"
            >
              {signingOut ? <Loader2 className="h-4 w-4 animate-spin text-zinc-400" /> : <LogOut className="h-4 w-4 shrink-0 text-zinc-400" />}
              <span>Sign out</span>
            </button>

            {actionError ? <p className="px-3 py-1.5 text-xs leading-5 text-red-300">{actionError}</p> : null}

            <div className="my-1 border-t border-zinc-800/80" />
            <div className="flex items-center justify-between rounded-lg border border-border bg-muted p-1">
              <ThemeButton active={activeTheme === "light"} title="Light Theme" onClick={() => selectTheme("light")}><Sun className="h-4 w-4" /></ThemeButton>
              <ThemeButton active={activeTheme === "dark"} title="Dark Theme" onClick={() => selectTheme("dark")}><Moon className="h-4 w-4" /></ThemeButton>
              <ThemeButton active={activeTheme === "system"} title="System Theme" onClick={() => selectTheme("system")}><Monitor className="h-4 w-4" /></ThemeButton>
            </div>
          </div>
        </div>
      ) : null}

      {showCreateModal ? (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-[#121215] p-6 shadow-2xl animate-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-4 border-b border-zinc-800">
              <h2 className="text-lg font-semibold text-white">Create New Organization</h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateOrg(e)} className="mt-4 flex flex-col gap-4">
              <div>
                <label htmlFor="create-organization-name" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Organization Name
                </label>
                <input
                  id="create-organization-name"
                  type="text"
                  required
                  maxLength={120}
                  placeholder="e.g. Acme Corp"
                  value={newOrgName}
                  onChange={(e) => setNewOrgName(e.target.value)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
                />
              </div>
              {actionError ? (
                <p className="text-xs text-red-400 leading-relaxed">{actionError}</p>
              ) : null}
              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="rounded-lg px-4 py-2 text-xs font-medium text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingOrg || !newOrgName.trim()}
                  className="flex items-center gap-2 rounded-lg bg-teal-500 px-4 py-2 text-xs font-medium text-black transition-colors hover:bg-teal-400 disabled:opacity-50"
                >
                  {creatingOrg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  <span>Create & Switch</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ThemeButton({ active, title, onClick, children }: { active: boolean; title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={cn(
        "flex h-7 w-16 items-center justify-center rounded-md transition-all",
        active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
      )}
    >
      {children}
    </button>
  );
}
