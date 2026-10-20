"use client";

/**
 * The Phone Numbers page: the saved-numbers list on the left, and either the
 * blurb or the selected number's summary on the right. Both "Create Phone
 * Number" entry points open the same six-provider dialog.
 */

import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { PhoneNumbersIcon, SidebarCollapseIcon } from "@/components/dashboard/icons";
import { ImportPhoneNumberModal } from "./ImportPhoneNumberModal";
import { PhoneNumbersListPanel } from "./PhoneNumbersListPanel";
import { PhoneNumberDetail } from "./PhoneNumberDetail";
import { ProviderAccountsPanel } from "./ProviderAccountsPanel";
import { ReleasingNumbers } from "./ReleasingNumbers";
import { useAuth } from "@/features/auth/AuthProvider";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";

export function PhoneNumbersView() {
  const { session } = useAuth();
  if (!session) return null;
  const canWrite = session.permissions.includes("*") || session.permissions.includes("phone_number:write");
  return <OrganizationPhoneNumbers key={session.organization.id} canWrite={canWrite} />;
}

function OrganizationPhoneNumbers({ canWrite }: { canWrite: boolean }) {
  const { numbers, hydrated, error, working, reload, createNumber, updateNumber, deleteNumber } = usePhoneNumbers();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  // The carrier accounts behind the numbers, beside the numbers themselves.
  const [showAccounts, setShowAccounts] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      const saved = localStorage.getItem("acalys_phonenumbers_sidebar_collapsed");
      return saved !== null ? saved === "true" : false;
    } catch {
      return false;
    }
  });

  const updateListCollapsed = (nextState: boolean | ((prev: boolean) => boolean)) => {
    setListCollapsed((prev) => {
      const resolved = typeof nextState === "function" ? nextState(prev) : nextState;
      try {
        localStorage.setItem("acalys_phonenumbers_sidebar_collapsed", String(resolved));
      } catch {}
      return resolved;
    });
  };

  const selected = numbers.find((n) => n.id === selectedId) ?? null;

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      {!listCollapsed ? (
        <PhoneNumbersListPanel
          canCreate={canWrite && hydrated && !working}
          numbers={numbers}
          query={query}
          selectedId={selected?.id ?? null}
          onQueryChange={setQuery}
          onSelect={(id) => { setSelectedId(id); setShowAccounts(false); }}
          onCreate={() => { if (canWrite && hydrated && !working) setModalOpen(true); }}
          footer={hydrated ? (
            <>
              <ReleasingNumbers refreshKey={numbers} canWrite={canWrite} />
              <Link href="/phone-numbers/india-messaging" className="block px-4 py-2 text-xs text-teal-300 hover:text-teal-200">India messaging (DLT) setup</Link>
            </>
          ) : null}
        />
      ) : null}

      <div className="flex min-h-0 min-w-0 grow flex-col overflow-hidden bg-neutral-900">
        <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 bg-neutral-900 px-3">
          <button
            type="button"
            aria-label={listCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => updateListCollapsed((v) => !v)}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-blue-100/10 bg-neutral-900 text-white/50 shadow-sm transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <SidebarCollapseIcon className={cn("h-4 w-4", listCollapsed && "rotate-180")} />
          </button>

          <button
            type="button"
            aria-pressed={showAccounts}
            onClick={() => setShowAccounts((value) => !value)}
            className={cn(
              "ml-auto h-8 cursor-pointer rounded-md border px-3 text-sm transition-colors",
              showAccounts
                ? "border-teal-500/40 bg-teal-500/10 text-teal-300"
                : "border-zinc-800 text-white/70 hover:border-zinc-700 hover:text-white",
            )}
          >
            Provider accounts
          </button>

          <button
            type="button"
            disabled={!canWrite || !hydrated || working}
            onClick={() => setModalOpen(true)}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Phone Number
          </button>
        </div>

        {error ? <div role="alert" className="px-6 py-3 text-sm text-rose-300">{error} <button type="button" onClick={reload} className="underline">Retry</button></div> : null}
        {/* Load server records before showing the empty state. */}
        {showAccounts ? (
          <ProviderAccountsPanel canWrite={canWrite} />
        ) : !hydrated ? (
          <div className="grow" />
        ) : selected ? (
          <PhoneNumberDetail
            number={selected}
            disabled={!canWrite || working || selected.status === "legacy"}
            onSave={async (patch) => { await updateNumber(selected, patch); }}
            onDelete={() => {
              void deleteNumber(selected).then(() => setSelectedId(null)).catch(() => {});
            }}
          />
        ) : (
          <div className="flex w-full grow items-center justify-center">
            <div className="w-[330px] text-left text-zinc-400">
              <PhoneNumbersIcon className="mb-2 h-20 w-20 text-zinc-600" />
              <h2 className="text-xl font-medium leading-7 text-white">Phone Numbers</h2>
              <p className="mb-4 text-white/40">
                Connect a number through a provider whose telephony adapter is available in this
                deployment. Provider availability is checked when you open the options.
              </p>
              <p className="text-white/80">
                Click &quot;Create Phone Number&quot; to add your first number.
              </p>
              <p className="mt-4 text-xs text-white/40">
                Acalys is not an emergency-calling service: it does not dial, transfer or forward to emergency numbers.
              </p>
            </div>
          </div>
        )}
      </div>

      {modalOpen ? (
        <ImportPhoneNumberModal
          onClose={() => setModalOpen(false)}
          onCreate={async (draft, key) => { const created = await createNumber(draft, key); setSelectedId(created.id); }}
        />
      ) : null}
    </div>
  );
}
