"use client";

import { useServerCredentials } from "./use-credentials";

/**
 * Settings → General Settings.
 *
 * Organization identity and limits, the webhook Server URL block, and the
 * delete-organization card. Switching cluster channel is confirmed first,
 * since the live dashboard reloads on that change.
 */

import { useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { WebhookEventSubscriptions } from "./WebhookEventSubscriptions";
import { WebhookDeliveryLog } from "./WebhookDeliveryLog";
import { Field, SETTINGS_INPUT, SettingsCard, SettingsHeader } from "./SettingsShell";
import {
  AuthorizationBlock,
  HeadersBlock,
  ServerUrlField,
  StaticIpRow,
  TimeoutField,
} from "./webhook-fields";
import { useSettings } from "@/features/settings/use-settings";

export function GeneralSettingsView() {
  const { settings, hydrated, patchOrg, setHideChannelPrompt } = useSettings();
  // Only credentials that can authenticate an outbound Runtime Server request. The server
  // answers this from safe metadata and still enforces it on attachment; this stops the
  // picker offering something that would be rejected on save.
  const serverCredentials = useServerCredentials("runtime_server_auth");
  // Real credentials from the encrypted server-side store; the browser settings store
  // deliberately no longer holds any.
  const org = settings.org;
  const [pendingChannel, setPendingChannel] = useState<string | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const [confirmName, setConfirmName] = useState("");

  const pickChannel = (channel: string) => {
    if (channel === org.channel) return;
    if (settings.hideChannelPrompt) {
      patchOrg({ channel });
      return;
    }
    setPendingChannel(channel);
  };

  if (!hydrated) {
    return (
      <>
        <SettingsHeader title="General Settings" />
        <div className="grow" />
      </>
    );
  }

  return (
    <>
      <SettingsHeader title="General Settings" />

      <div className="hide-scrollbar grow overflow-y-auto p-4">
        <div className="mx-auto w-full max-w-[1200px] space-y-5">
          <SettingsCard
            title="Organization"
            description="Your organization's identity, routing, limits, and security details."
          >
            <Field label="Organization Name" htmlFor="org-name">
              <input
                id="org-name"
                value={org.name}
                onChange={(e) => patchOrg({ name: e.target.value })}
                className={SETTINGS_INPUT}
              />
            </Field>

            <Field label="Organization Email" htmlFor="org-email">
              <input
                id="org-email"
                type="email"
                value={org.email}
                onChange={(e) => patchOrg({ email: e.target.value })}
                className={SETTINGS_INPUT}
              />
            </Field>

            <Field label="Organization ID">
              <CopyRow value={org.orgId} label="Organization ID" />
            </Field>

            <Field label="Wallet ID">
              <CopyRow value={org.walletId} label="Wallet ID" />
            </Field>

            <Field
              label="Channel"
              hint="This controls which cluster your org's API requests will be routed to."
            >
              <div className="flex gap-2">
                {["daily", "weekly"].map((channel) => (
                  <button
                    key={channel}
                    type="button"
                    aria-pressed={org.channel === channel}
                    onClick={() => pickChannel(channel)}
                    className={cn(
                      "h-9 flex-1 cursor-pointer rounded-md text-sm capitalize transition-colors",
                      org.channel === channel
                        ? "bg-teal-600/25 text-teal-200"
                        : "bg-neutral-900 text-white/70 hover:bg-zinc-800",
                    )}
                  >
                    {channel}
                  </button>
                ))}
              </div>
            </Field>

            <Field
              label="Call Concurrency Limit"
              htmlFor="org-concurrency"
              hint={
                <>
                  The maximum number of simultaneous calls your organization can have active at
                  once. Update it on the <span className="underline">Billing Page</span>.
                </>
              }
            >
              <input
                id="org-concurrency"
                type="number"
                min={1}
                value={org.concurrencyLimit}
                onChange={(e) => patchOrg({ concurrencyLimit: Number(e.target.value) })}
                className={SETTINGS_INPUT}
              />
            </Field>

            <Field
              label="API Rate Limit (req/min)"
              htmlFor="org-rate"
              hint="The maximum number of API requests your organization can make per minute. Contact support to increase your limit."
            >
              <input
                id="org-rate"
                type="number"
                min={1}
                value={org.rateLimit}
                onChange={(e) => patchOrg({ rateLimit: Number(e.target.value) })}
                className={SETTINGS_INPUT}
              />
            </Field>

            <AddOnRow
              title="HIPAA Enabled"
              description="Purchase the HIPAA add-on for your organization to enable HIPAA-compliant storage"
            />
            <AddOnRow
              title="Zero Data Retention (ZDR)"
              description="Purchase the ZDR add-on for your organization to enable Zero Data Retention"
            />

            <div className="mt-5 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white">
                  Auto Transcriber Fallback for New Assistants
                </p>
                <p className="mt-1 text-sm text-white/45">
                  When enabled, new assistants created in this org will automatically have
                  transcriber fallback enabled by default.
                </p>
              </div>
              <Toggle
                on={org.autoTranscriberFallback}
                onChange={(v) => patchOrg({ autoTranscriberFallback: v })}
                label="Auto Transcriber Fallback for New Assistants"
              />
            </div>
          </SettingsCard>

          <SettingsCard
            title="Webhook Events"
            description="Which platform events Acalys delivers to your Server URL. Selecting nothing means every event, including ones added later."
          >
            <WebhookEventSubscriptions />
          </SettingsCard>

          <SettingsCard
            title="Webhook Deliveries"
            description="Recent delivery attempts, grouped by event. Replaying re-sends the original event to your current Server URL; it never changes past attempts."
          >
            <WebhookDeliveryLog />
          </SettingsCard>

          <SettingsCard
            title="Server URL"
            description="Where Acalys sends this organization's webhooks, and the headers and timeout used for every request."
          >
            <div className="mt-5">
              <ServerUrlField value={org.serverUrl} onChange={(v) => patchOrg({ serverUrl: v })} />
            </div>

            <div className="mt-5">
              <TimeoutField
                value={org.timeout}
                max={300}
                onChange={(v) => patchOrg({ timeout: v })}
              />
            </div>

            <AuthorizationBlock
              credentials={serverCredentials.credentials}
              value={org.credentialId}
              onChange={(v) => patchOrg({ credentialId: v })}
            />

            <HeadersBlock headers={org.headers} onChange={(headers) => patchOrg({ headers })} />

            <StaticIpRow
              on={org.staticIps}
              onChange={(v) => patchOrg({ staticIps: v })}
              toggle={({ on, onChange }) => (
                <Toggle on={on} onChange={onChange} label="Static IP Addresses" />
              )}
            />

            <div className="mt-5 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => patchOrg({ serverUrl: "", headers: [], credentialId: "none" })}
                className="h-9 cursor-pointer rounded-md px-4 text-sm text-white/80 transition-colors hover:text-white"
              >
                Clear
              </button>
              <button
                type="button"
                className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500"
              >
                Save
              </button>
            </div>
          </SettingsCard>

          <SettingsCard
            danger
            title="Delete Organization"
            description="Permanently remove your organization and all its contents. This action cannot be undone, so please proceed with caution."
          >
            <p className="mt-5 text-sm text-white/85">
              To confirm, please type your organization name:{" "}
              <span className="font-semibold text-white">{org.name}</span>
            </p>
            <input
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
              placeholder="Enter organization name"
              aria-label="Confirm organization name"
              className={cn(SETTINGS_INPUT, "mt-3")}
            />
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                disabled={confirmName !== org.name}
                className="h-10 cursor-pointer rounded-md bg-red-600/90 px-4 text-sm font-medium text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Delete Organization
              </button>
            </div>
          </SettingsCard>
        </div>
      </div>

      {pendingChannel ? (
        <ChannelDialog
          from={org.channel}
          to={pendingChannel}
          dontAsk={dontAsk}
          onDontAsk={setDontAsk}
          onCancel={() => setPendingChannel(null)}
          onConfirm={() => {
            patchOrg({ channel: pendingChannel });
            if (dontAsk) setHideChannelPrompt(true);
            setPendingChannel(null);
          }}
        />
      ) : null}
    </>
  );
}

function AddOnRow({ title, description }: { title: string; description: string }) {
  return (
    <div className="mt-5 flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-white">{title}</p>
        <p className="mt-1 text-sm text-white/45">{description}</p>
      </div>
      <button
        type="button"
        className="h-9 shrink-0 cursor-pointer rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
      >
        Purchase Add-on
      </button>
    </div>
  );
}

function CopyRow({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <input
        readOnly
        value={value}
        aria-label={label}
        className={cn(SETTINGS_INPUT, "font-mono text-white/80")}
      />
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          } catch {
            // Clipboard access can be denied; the value is selectable anyway.
          }
        }}
        className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-white/5 hover:text-white"
      >
        {copied ? <Check className="h-4 w-4 text-teal-400" /> : <Copy className="h-4 w-4" />}
      </button>
    </div>
  );
}

function ChannelDialog({
  from,
  to,
  dontAsk,
  onDontAsk,
  onCancel,
  onConfirm,
}: {
  from: string;
  to: string;
  dontAsk: boolean;
  onDontAsk: (v: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const label = (channel: string) => channel.charAt(0).toUpperCase() + channel.slice(1);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Switch channel"
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in w-full max-w-[540px] rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <h2 className="flex-1 text-base font-semibold text-white">
            Are you sure you want to switch channels?
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2 text-sm leading-6 text-white/60">
          You are about to switch from the <span className="font-semibold text-white">{label(from)}</span>{" "}
          channel to the <span className="font-semibold text-white">{label(to)}</span> channel. This
          change will <span className="font-semibold text-white">reload the dashboard</span> , and
          features and behaviors may vary between channels.
        </p>

        <div className="mt-5 flex items-center gap-3">
          <button
            type="button"
            role="checkbox"
            aria-checked={dontAsk}
            onClick={() => onDontAsk(!dontAsk)}
            className="flex cursor-pointer items-center gap-2.5 text-sm text-white/80"
          >
            <span
              className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
                dontAsk ? "border-teal-500 bg-teal-600 text-white" : "border-zinc-700",
              )}
            >
              {dontAsk ? <Check className="h-3 w-3" /> : null}
            </span>
            Don&apos;t show me this again
          </button>

          <div className="ml-auto flex items-center gap-3">
            <button
              type="button"
              onClick={onCancel}
              className="h-9 cursor-pointer rounded-md border border-zinc-700 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onConfirm}
              className="h-9 cursor-pointer rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              Switch Channel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
