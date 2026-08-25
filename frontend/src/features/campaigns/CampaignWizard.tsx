"use client";

import { useServerCredentials } from "@/features/settings/use-credentials";

/**
 * The New Campaign wizard. Presentation remains independent from the campaign
 * persistence/runtime layer so backend integration does not reshape the UI.
 */

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronLeft, Info, Trash2, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { CreatableSelect } from "@/components/dashboard/CreatableSelect";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import {
  AuthorizationBlock,
  HeadersBlock,
  ServerUrlField,
  StaticIpRow,
  TimeoutField,
  WEBHOOK_INPUT,
} from "../settings/webhook-fields";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";
import { useSquads } from "@/features/squads/use-squads";
import { useSettings } from "@/features/settings/use-settings";
import { useCampaigns } from "@/features/campaigns/use-campaigns";
import {
  detailsComplete,
  emptyCampaignDraft,
  type CampaignDraft,
  type CampaignWebhook,
} from "@/types/acalys-campaign";
import { acalysDocsUrl } from "@/lib/product-links";

const STEPS = ["Campaign Details", "Contacts", "Schedule"];

export function CampaignWizard() {
  const router = useRouter();
  const { numbers } = usePhoneNumbers();
  const { squads } = useSquads();
  const { settings } = useSettings();
  const serverCredentials = useServerCredentials();
  // Real credentials from the encrypted server-side store; the browser settings store
  // deliberately no longer holds any.
  const { createCampaign } = useCampaigns();

  const orgLimit = settings.org.concurrencyLimit;
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<CampaignDraft>(() => emptyCampaignDraft(orgLimit));

  const set = <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  const setWebhook = <K extends keyof CampaignWebhook>(key: K, value: CampaignWebhook[K]) =>
    setDraft((prev) => ({ ...prev, webhook: { ...prev.webhook, [key]: value } }));

  const numberOptions = useMemo(
    () => numbers.map((n) => ({ id: n.id, label: n.label || n.number })),
    [numbers],
  );
  const assistantOptions = useMemo(
    () => METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name })),
    [],
  );
  const squadOptions = useMemo(() => squads.map((s) => ({ id: s.id, label: s.name })), [squads]);

  const canAdvance =
    step === 0 ? detailsComplete(draft) : step === 1 ? draft.contacts.length > 0 : true;

  const finish = () => {
    createCampaign(draft);
    router.push("/campaigns");
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <button
          type="button"
          aria-label="Back to campaigns"
          onClick={() => router.push("/campaigns")}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-zinc-800 text-white/60 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <h1 className="font-semibold">New campaign</h1>
      </div>

      <div className="hide-scrollbar grow overflow-y-auto px-4 py-8">
        <Stepper current={step} />

        <div className="mx-auto mt-8 w-full max-w-[500px]">
          {step === 0 ? (
            <>
              <Labeled label="Campaign name" htmlFor="campaign-name">
                <input
                  id="campaign-name"
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="Campaign initiative"
                  className={WEBHOOK_INPUT}
                />
              </Labeled>

              <div className="mt-5">
                <span className="mb-2 flex items-center gap-1.5 text-sm font-medium text-white">
                  Phone Number
                  <span title="The number these calls are placed from">
                    <Info className="h-3.5 w-3.5 text-white/40" />
                  </span>
                </span>
                <CreatableSelect
                  value={draft.phoneNumberId}
                  options={numberOptions}
                  placeholder="+ Create phone number"
                  createLabel="Create phone number"
                  ariaLabel="Phone Number"
                  onChange={(v) => set("phoneNumberId", v)}
                  onCreate={() => router.push("/phone-numbers")}
                />
              </div>

              <div className="mt-4 flex gap-3 rounded-lg border border-zinc-800 bg-white/[0.02] p-4">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                <p className="text-sm leading-5 text-white/55">
                  <span className="font-semibold text-white">Best Practices</span> Learn how to
                  avoid spam flagging and optimize your calling strategy for better success rates.{" "}
                  <a
                    href={acalysDocsUrl("/outbound/spam-flagging")}
                    target="_blank"
                    rel="noreferrer"
                    className="text-teal-400 transition-colors hover:text-teal-300 hover:underline"
                  >
                    Spam flagging best practices
                  </a>
                </p>
              </div>

              <div className="mt-5">
                <span className="mb-2 block text-sm font-medium text-white">Who makes the calls</span>
                <div className="flex gap-0">
                  {(["assistant", "squad"] as const).map((caller) => (
                    <button
                      key={caller}
                      type="button"
                      aria-pressed={draft.caller === caller}
                      onClick={() => {
                        set("caller", caller);
                        // The id belongs to the other list, so it can't carry over.
                        set("callerId", "");
                      }}
                      className={cn(
                        "h-9 flex-1 cursor-pointer text-sm capitalize transition-colors first:rounded-l-md last:rounded-r-md",
                        draft.caller === caller
                          ? "bg-teal-600/25 text-teal-200"
                          : "bg-neutral-900 text-white/70 hover:bg-zinc-800",
                      )}
                    >
                      {caller}
                    </button>
                  ))}
                </div>
              </div>

              <div className="mt-3">
                {draft.caller === "assistant" ? (
                  <CreatableSelect
                    value={draft.callerId}
                    options={assistantOptions}
                    placeholder="Select"
                    createLabel="Create assistant"
                    ariaLabel="Select assistant"
                    onChange={(v) => set("callerId", v)}
                    onCreate={() => router.push("/assistants")}
                  />
                ) : (
                  <CreatableSelect
                    value={draft.callerId}
                    options={squadOptions}
                    placeholder="Select"
                    createLabel="Create squad"
                    ariaLabel="Select squad"
                    onChange={(v) => set("callerId", v)}
                    onCreate={() => router.push("/squads")}
                  />
                )}
              </div>

              <div className="mt-6">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-white">Max Concurrency</span>
                  <span className="text-sm text-white/50">
                    {draft.maxConcurrency} / {orgLimit}
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={orgLimit}
                  value={draft.maxConcurrency}
                  onChange={(e) => set("maxConcurrency", Number(e.target.value))}
                  aria-label="Max Concurrency"
                  className="mt-3 h-1 w-full cursor-pointer appearance-none rounded-full bg-zinc-700 accent-teal-500"
                />
                <p className="mt-2 text-xs leading-5 text-white/45">
                  Maximum number of calls placed at the same time for this campaign. The upper bound
                  is your organization&apos;s concurrency limit.
                </p>
              </div>

              <WebhookPanel
                webhook={draft.webhook}
                credentials={serverCredentials.credentials}
                onChange={setWebhook}
              />
            </>
          ) : null}

          {step === 1 ? <ContactsStep draft={draft} onChange={set} /> : null}
          {step === 2 ? <ScheduleStep draft={draft} onChange={set} /> : null}
        </div>
      </div>

      <div className="flex h-[60px] shrink-0 items-center justify-between border-t border-zinc-800 px-4">
        <button
          type="button"
          onClick={() => (step === 0 ? router.push("/campaigns") : setStep((s) => s - 1))}
          className="h-9 cursor-pointer rounded-md border border-zinc-800 px-4 text-sm text-white/85 transition-colors hover:bg-zinc-800"
        >
          Back
        </button>
        <button
          type="button"
          disabled={!canAdvance}
          onClick={() => (step === STEPS.length - 1 ? finish() : setStep((s) => s + 1))}
          className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {step === STEPS.length - 1 ? "Create campaign" : "Next"}
        </button>
      </div>
    </div>
  );
}

function Stepper({ current }: { current: number }) {
  return (
    <div className="mx-auto flex w-full max-w-[520px] items-start">
      {STEPS.map((label, i) => (
        <div key={label} className="flex min-w-0 flex-1 items-start">
          <div className="flex min-w-0 flex-1 flex-col items-center">
            <span
              className={cn(
                "flex h-7 w-7 items-center justify-center rounded-full text-sm font-medium transition-colors",
                i === current
                  ? "bg-teal-500 text-black"
                  : i < current
                    ? "bg-teal-600/30 text-teal-200"
                    : "border border-zinc-700 text-white/45",
              )}
            >
              {i + 1}
            </span>
            <span
              className={cn(
                "mt-2 whitespace-nowrap text-sm",
                i === current ? "text-white" : "text-white/45",
              )}
            >
              {label}
            </span>
          </div>
          {i < STEPS.length - 1 ? (
            <span aria-hidden className="mt-3.5 h-px flex-1 bg-zinc-700" />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function Labeled({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-2 block text-sm font-medium text-white">
        {label}
      </label>
      {children}
    </div>
  );
}

function WebhookPanel({
  webhook,
  credentials,
  onChange,
}: {
  webhook: CampaignWebhook;
  /** Non-secret picker options only. */
  credentials: { id: string; name: string }[];
  onChange: <K extends keyof CampaignWebhook>(key: K, value: CampaignWebhook[K]) => void;
}) {
  const [open, setOpen] = useState(false);
  const noServerUrl = webhook.serverUrl.trim() === "";

  return (
    <div className="mt-6 rounded-lg border border-zinc-800">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 p-4 text-left"
      >
        <span className="text-sm font-medium text-white">Webhook settings (optional)</span>
        <ChevronDown
          className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")}
        />
      </button>

      {open ? (
        <div className="border-t border-zinc-800/70 p-4">
          <ServerUrlField value={webhook.serverUrl} onChange={(v) => onChange("serverUrl", v)} />

          <div className="mt-5">
            <TimeoutField
              value={webhook.timeout}
              max={30}
              onChange={(v) => onChange("timeout", v)}
            />
          </div>

          <AuthorizationBlock
            credentials={credentials}
            value={webhook.credentialId}
            onChange={(v) => onChange("credentialId", v)}
          />

          <HeadersBlock headers={webhook.headers} onChange={(h) => onChange("headers", h)} />

          <StaticIpRow
            on={webhook.staticIps}
            onChange={(v) => onChange("staticIps", v)}
            toggle={({ on, onChange: change }) => (
              <Toggle on={on} onChange={change} label="Static IP Addresses" />
            )}
          />

          <GatedToggle
            title="Pre-dial webhook"
            description="Called before each contact is dialed to check whether the contact is eligible. Contacts are skipped when the webhook marks them ineligible or can't be reached."
            warning="Add a server URL in order to enable a pre-dial webhook."
            disabled={noServerUrl}
            on={webhook.preDialWebhook}
            onChange={(v) => onChange("preDialWebhook", v)}
          />

          <GatedToggle
            title="Server messages"
            description="These are the messages that will be sent to the Server URL configured."
            warning="Add a server URL in order to receive server messages."
            disabled={noServerUrl}
            on={webhook.serverMessages}
            onChange={(v) => onChange("serverMessages", v)}
          />
        </div>
      ) : null}
    </div>
  );
}

function GatedToggle({
  title,
  description,
  warning,
  disabled,
  on,
  onChange,
}: {
  title: string;
  description: string;
  warning: string;
  disabled: boolean;
  on: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="mt-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">{title}</p>
          <p className="mt-1 text-xs leading-5 text-white/45">{description}</p>
        </div>
        <span className={cn(disabled && "pointer-events-none opacity-50")}>
          <Toggle on={on && !disabled} onChange={onChange} label={title} />
        </span>
      </div>
      {disabled ? (
        <p className="mt-3 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-300/90">
          {warning}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Step 2 was not in the capture. It collects the contact list the campaign
 * dials — pasted numbers here, since there's no upload endpoint behind it.
 */
function ContactsStep({
  draft,
  onChange,
}: {
  draft: CampaignDraft;
  onChange: <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => void;
}) {
  const [bulk, setBulk] = useState("");

  const addAll = () => {
    const parsed = bulk
      .split(/[\n,]/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((number) => ({ id: crypto.randomUUID(), number, name: "" }));
    if (parsed.length === 0) return;
    onChange("contacts", [...draft.contacts, ...parsed]);
    setBulk("");
  };

  return (
    <>
      <Labeled label="Contacts" htmlFor="campaign-contacts">
        <textarea
          id="campaign-contacts"
          value={bulk}
          onChange={(e) => setBulk(e.target.value)}
          rows={5}
          placeholder={"+14155551234\n+14155555678"}
          className="w-full resize-y rounded-md border border-zinc-800 bg-neutral-900 px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60"
        />
      </Labeled>
      <p className="mt-2 text-xs text-white/45">
        One number per line, or comma separated. These are the contacts the campaign will dial.
      </p>
      <button
        type="button"
        onClick={addAll}
        className="mt-3 flex h-9 cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
      >
        <Upload className="h-4 w-4" />
        Add contacts
      </button>

      {draft.contacts.length > 0 ? (
        <ul className="mt-5 space-y-2">
          {draft.contacts.map((contact) => (
            <li
              key={contact.id}
              className="flex items-center gap-3 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-2"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-white/85">
                {contact.number}
              </span>
              <button
                type="button"
                aria-label={`Remove ${contact.number}`}
                onClick={() =>
                  onChange(
                    "contacts",
                    draft.contacts.filter((c) => c.id !== contact.id),
                  )
                }
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-5 rounded-lg border border-dashed border-zinc-800 py-8 text-center text-sm text-white/40">
          No contacts added yet
        </p>
      )}
    </>
  );
}

/** Step 3 was not in the capture — start now, or pick a time. */
function ScheduleStep({
  draft,
  onChange,
}: {
  draft: CampaignDraft;
  onChange: <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => void;
}) {
  return (
    <>
      <Labeled label="When should this campaign run?">
        <FilterSelect
          value={draft.scheduleMode}
          options={[
            { id: "now", label: "Start immediately" },
            { id: "later", label: "Schedule for later" },
          ]}
          placeholder="Start immediately"
          clearable={false}
          triggerClassName="h-10"
          onChange={(v) => v && onChange("scheduleMode", v)}
        />
      </Labeled>

      {draft.scheduleMode === "later" ? (
        <div className="mt-5">
          <label htmlFor="campaign-when" className="mb-2 block text-sm font-medium text-white">
            Start time
          </label>
          <input
            id="campaign-when"
            type="datetime-local"
            value={draft.scheduledFor}
            onChange={(e) => onChange("scheduledFor", e.target.value)}
            className={WEBHOOK_INPUT}
          />
        </div>
      ) : null}

      <div className="mt-6 rounded-lg border border-zinc-800 bg-white/[0.02] p-4 text-sm">
        <p className="font-medium text-white">Ready to launch</p>
        <p className="mt-1 text-white/50">
          {draft.contacts.length} contact{draft.contacts.length === 1 ? "" : "s"} ·{" "}
          {draft.maxConcurrency} concurrent call
          {draft.maxConcurrency === 1 ? "" : "s"}
        </p>
      </div>
    </>
  );
}
