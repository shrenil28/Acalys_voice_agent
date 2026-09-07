"use client";

/**
 * The Phone Numbers page: the saved-numbers list on the left, and either the
 * blurb or the selected number's summary on the right. Both "Create Phone
 * Number" entry points open the same six-provider dialog.
 */

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { PhoneNumbersIcon, SidebarCollapseIcon } from "@/components/dashboard/icons";
import { Toggle } from "../assistants/panel-primitives";
import { formatLogTime } from "../logs/log-cells";
import { ImportPhoneNumberModal } from "./ImportPhoneNumberModal";
import { PhoneNumbersListPanel } from "./PhoneNumbersListPanel";
import { phoneProviderDef } from "./phone-number-providers";
import { useAuth } from "@/features/auth/AuthProvider";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";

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
          onSelect={setSelectedId}
          onCreate={() => { if (canWrite && hydrated && !working) setModalOpen(true); }}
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
            disabled={!canWrite || !hydrated || working}
            onClick={() => setModalOpen(true)}
            className="ml-auto flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Phone Number
          </button>
        </div>

        {error ? <div role="alert" className="px-6 py-3 text-sm text-rose-300">{error} <button type="button" onClick={reload} className="underline">Retry</button></div> : null}
        {/* Load server records before showing the empty state. */}
        {!hydrated ? (
          <div className="grow" />
        ) : selected ? (
          <PhoneNumberDetail
            key={`${selected.id}:${selected.revision}`}
            number={selected}
            disabled={!canWrite || working || selected.status === "legacy"}
            onLabelChange={async (label) => { await updateNumber(selected, { label }); }}
            onSmsChange={(smsEnabled) => { void updateNumber(selected, { smsEnabled }).catch(() => {}); }}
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
                Provision a free Acalys number or import one you already own from Twilio, Vonage,
                Telnyx, or your own SIP trunk.
              </p>
              <p className="text-white/80">
                Click &quot;Create Phone Number&quot; to add your first number.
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

function PhoneNumberDetail({
  number,
  disabled,
  onLabelChange,
  onSmsChange,
  onDelete,
}: {
  number: AcalysPhoneNumber;
  disabled: boolean;
  onLabelChange: (label: string) => Promise<void>;
  onSmsChange: (smsEnabled: boolean) => void;
  onDelete: () => void;
}) {
  const def = phoneProviderDef(number.provider);
  const [label, setLabel] = useState(number.label);

  return (
    <div className="hide-scrollbar grow overflow-y-auto p-6">
      <div className="mx-auto w-full max-w-[640px] space-y-5">
        <div className="flex items-start gap-3">
          <span
            className={cn(
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border",
              def.badge,
            )}
          >
            <PhoneNumbersIcon className="h-5 w-5" />
          </span>
          <div className="min-w-0 grow">
            <h1 className="truncate font-mono text-lg font-medium text-white">{number.number}</h1>
            <p className="mt-0.5 text-sm text-white/40">
              {def.shortLabel} · Added {formatLogTime(number.createdAt)}
            </p>
          </div>
          <button
            type="button"
            aria-label={`Delete ${number.number}`}
            disabled={disabled}
            onClick={onDelete}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>

        <p role="status" className="rounded-lg border border-zinc-800 p-4 text-sm text-zinc-400">
          {number.status === "requires_setup" ? "Setup required — provider routing is not connected. This number cannot place or receive calls through Acalys yet." : "Existing endpoint — provider reconciliation is required before editing."}
        </p>
        <div>
          <label htmlFor="detail-label" className="mb-2 block text-sm font-medium text-white">
            Label
          </label>
          <input
            id="detail-label"
            value={label}
            disabled={disabled}
            placeholder="Label for Phone Number"
            onChange={(e) => setLabel(e.target.value)}
            className="h-10 w-full rounded-md border border-zinc-800 bg-neutral-950 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60"
          />
        </div>

        <button type="button" disabled={disabled || label === number.label} onClick={() => void onLabelChange(label).catch(() => {})} className="rounded-md border border-zinc-700 px-4 py-2 text-sm disabled:opacity-40">Save label</button>

        {number.provider === "twilio" ? (
          <div className="flex items-center justify-between gap-4 rounded-lg border border-zinc-800 bg-white/[0.02] p-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white">SMS Enabled</p>
              <p className="mt-1 text-sm text-white/50">
                Enable SMS messaging for this phone number
              </p>
            </div>
            <Toggle on={number.smsEnabled} onChange={(value) => { if (!disabled) onSmsChange(value); }} label="SMS enabled" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
