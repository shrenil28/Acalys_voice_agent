"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { phoneProviderDef } from "./phone-number-providers";
import { AddAccountModal } from "./AddAccountModal";
import { ReplaceCredentialsModal } from "./ReplaceCredentialsModal";
import { summarizeAccount, type HealthTone } from "./provider-account-health";
import { useProviderAccounts } from "./use-provider-accounts";
import { formatLogTime } from "@/features/logs/log-cells";
import type { PhoneNumberProvider } from "@/types/acalys-phone-number";
import type { TelephonyProviderAccount } from "@/types/telephony-provider-account";

const TONE_CHIP: Record<HealthTone, string> = {
  ok: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
  pending: "border-sky-500/30 bg-sky-500/10 text-sky-200",
  attention: "border-amber-500/30 bg-amber-500/10 text-amber-200",
  error: "border-rose-500/30 bg-rose-500/10 text-rose-200",
};
const TONE_DOT: Record<HealthTone, string> = {
  ok: "bg-emerald-400", pending: "bg-sky-400", attention: "bg-amber-400", error: "bg-rose-400",
};

const BUTTON = "h-8 cursor-pointer rounded-md border border-zinc-800 px-3 text-sm text-white/80 transition-colors hover:border-zinc-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";

/**
 * The carrier accounts behind the organization's numbers: whether each is healthy and what to do
 * if it is not, checking its credentials, replacing them, and removing one nothing uses.
 *
 * Health is Acalys' own view of its records -- no carrier is called to render it -- so it opens
 * fast and never leaks carrier text. Credentials are never displayed, only replaced.
 */
export function ProviderAccountsPanel({ canWrite }: { canWrite: boolean }) {
  const { accounts, health, hydrated, error, workingId, reload, createAccount, verify, replaceCredentials, remove } = useProviderAccounts();
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState<TelephonyProviderAccount | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);

  if (!hydrated) return <div className="grow" />;

  return (
    <div className="hide-scrollbar grow overflow-y-auto p-6">
      <div className="mx-auto w-full max-w-[760px] space-y-4 pb-24">
        <div className="flex items-start gap-3">
          <div className="min-w-0 grow">
            <h1 className="text-lg font-medium text-white">Provider accounts</h1>
            <p className="mt-1 text-sm text-white/50">
              The carrier accounts your phone numbers use. Acalys configures your carrier through them, so an
              account that stops working stops its numbers from ringing.
            </p>
          </div>
          {canWrite ? (
            <button type="button" disabled={workingId !== null} className={BUTTON} onClick={() => setAdding(true)}>
              Add account
            </button>
          ) : null}
        </div>

        {error ? (
          <p role="alert" className="text-sm text-rose-300">
            {error} <button type="button" onClick={reload} className="underline">Retry</button>
          </p>
        ) : null}

        {accounts.length === 0 && !error ? (
          <p className="rounded-lg border border-zinc-800 p-4 text-sm text-zinc-400">
            No provider accounts yet. Add one here, or import a phone number from a carrier, which creates one.
          </p>
        ) : null}

        {accounts.map((account) => {
          const summary = summarizeAccount(account, health.find((entry) => entry.accountId === account.id) ?? null);
          const working = workingId === account.id;
          const label = phoneProviderDef(account.provider as PhoneNumberProvider).shortLabel;
          return (
            <section key={account.id} aria-label={account.name} className="rounded-lg border border-zinc-800 bg-neutral-950/40 p-4">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 grow">
                  <h2 className="truncate text-[15px] font-medium text-white">{account.name}</h2>
                  <p className="text-xs text-white/40">
                    {label} · credentials replaced {formatLogTime(account.secretRotatedAt)}
                    {account.verificationCheckedAt ? ` · checked ${formatLogTime(account.verificationCheckedAt)}` : ""}
                  </p>
                </div>
                <span className={cn("rounded-full border px-2.5 py-0.5 text-xs font-medium", TONE_CHIP[summary.tone])}>
                  {summary.headline}
                </span>
              </div>

              <ul className="mt-3 space-y-1.5">
                {summary.items.map((item) => (
                  <li key={item.area} className="flex items-start gap-2 text-sm">
                    <span aria-hidden className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", TONE_DOT[item.tone])} />
                    <span className="text-white/70"><span className="font-medium text-white/90">{item.area}.</span> {item.text}</span>
                  </li>
                ))}
              </ul>

              {canWrite ? (
                <div className="mt-4 flex flex-wrap gap-2">
                  <button type="button" disabled={workingId !== null} className={BUTTON} onClick={() => void verify(account).catch(() => undefined)}>
                    {working ? "Working…" : "Check credentials"}
                  </button>
                  <button type="button" disabled={workingId !== null} className={BUTTON} onClick={() => setReplacing(account)}>
                    Replace credentials
                  </button>
                  {confirmingDelete === account.id ? (
                    <>
                      <button
                        type="button"
                        disabled={workingId !== null}
                        className={cn(BUTTON, "border-rose-500/40 text-rose-200 hover:border-rose-400")}
                        onClick={() => void remove(account).then(() => setConfirmingDelete(null)).catch(() => setConfirmingDelete(null))}
                      >
                        Confirm delete
                      </button>
                      <button type="button" className={BUTTON} onClick={() => setConfirmingDelete(null)}>Keep</button>
                    </>
                  ) : (
                    <button type="button" disabled={workingId !== null} className={cn(BUTTON, "ml-auto")} onClick={() => setConfirmingDelete(account.id)}>
                      Delete account
                    </button>
                  )}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>

      {adding ? (
        <AddAccountModal onClose={() => setAdding(false)} onCreate={createAccount} />
      ) : null}
      {replacing ? (
        <ReplaceCredentialsModal
          account={replacing}
          onClose={() => setReplacing(null)}
          onReplace={(credentials) => replaceCredentials(replacing, credentials)}
        />
      ) : null}
    </div>
  );
}
