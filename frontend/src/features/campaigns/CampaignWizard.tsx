"use client";

/**
 * The New Campaign wizard.
 *
 * Visually unchanged: the same stepper, the same card and input treatments, the same webhook
 * panel, the same footer. What changed is that every picker now reads real organization state
 * and Launch creates a durable Campaign through the API instead of writing to localStorage.
 *
 * The Contacts step is the substantial addition. Pasting numbers was never audience authoring
 * -- it could not carry a name, could not carry the dynamic columns a personalized call needs,
 * and gave no way to see what was about to be launched.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Download, Info, Trash2, Upload, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { CreatableSelect } from "@/components/dashboard/CreatableSelect";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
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
import { useServerCredentials } from "@/features/settings/use-credentials";
import { useCampaigns } from "@/features/campaigns/use-campaigns";
import { listAssistants } from "@/lib/api/assistants";
import { getCampaign, listCampaignContacts } from "@/lib/api/campaigns";
import { messageOf } from "@/lib/api/client";
import type { CreateCampaignCustomer, CreateCampaignInput } from "@/lib/api/campaigns";
import {
  CSV_TEMPLATE,
  MAX_CAMPAIGN_CONTACTS,
  MAX_CAMPAIGN_CSV_BYTES,
  normalizeNumber,
  parseContactsCsv,
  type ParsedCsvError,
} from "@/features/campaigns/campaign-csv";
import {
  MAX_SCHEDULE_DAYS_AHEAD,
  WEEKDAYS,
  clockToMinutes,
  contactsFromCsv,
  detailsComplete,
  draftFromCampaign,
  emptyCampaignDraft,
  timezoneOptions,
  zonedLocalToIso,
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
  const { createCampaign } = useCampaigns({ pollMs: 0 });

  const orgLimit = settings.org.concurrencyLimit;
  const searchParams = useSearchParams();
  const duplicateFrom = searchParams.get("duplicateFrom");
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<CampaignDraft>(() => emptyCampaignDraft(orgLimit));
  const [hydrating, setHydrating] = useState(Boolean(duplicateFrom));
  const [hydrateError, setHydrateError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  /**
   * Generated once per wizard, not per click.
   *
   * This is what makes Launch safe to press twice. A key minted per request would be different
   * on the retry and would create a second campaign -- which is ten thousand more phone calls.
   */
  const [idempotencyKey] = useState(() => `campnew_${crypto.randomUUID()}`);

  const assistants = useRealAssistants();

  const set = <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  const setWebhook = <K extends keyof CampaignWebhook>(key: K, value: CampaignWebhook[K]) =>
    setDraft((prev) => ({ ...prev, webhook: { ...prev.webhook, [key]: value } }));

  const numberOptions = useMemo(
    () => numbers.map((n) => ({ id: n.id, label: n.label || n.number })),
    [numbers],
  );
  const assistantOptions = useMemo(
    () => assistants.map((a) => ({ id: a.id, label: a.name })),
    [assistants],
  );
  const squadOptions = useMemo(() => squads.map((s) => ({ id: s.id, label: s.name })), [squads]);

  const scheduleIssue = useMemo(() => scheduleProblem(draft), [draft]);
  const webhookIssue = useMemo(() => webhookProblem(draft), [draft]);
  // The webhook is checked again at Launch, not only on its own step: Back and Next are the
  // only way to it today, but a launch that shipped a header without its value would fail
  // silently, and the extra check costs nothing.
  const canAdvance =
    step === 0 ? detailsComplete(draft) && webhookIssue === null
      : step === 1 ? draft.contacts.length > 0
        : scheduleIssue === null && webhookIssue === null;

  /**
   * Load the campaign being duplicated, and fill the form with it.
   *
   * The audience is fetched in full rather than one page, because the copy has to BE the
   * source's audience -- a duplicate that silently kept the first fifty contacts of a
   * four-thousand-contact campaign is the kind of wrong that nobody notices until the calls
   * that should have gone out did not.
   */
  useEffect(() => {
    if (!duplicateFrom) return;
    let cancelled = false;
    const controller = new AbortController();

    void (async () => {
      try {
        const source = await getCampaign(duplicateFrom, {}, controller.signal);
        const collected: Awaited<ReturnType<typeof listCampaignContacts>>["results"] = [];
        const pageSize = 1000;
        for (let page = 1; ; page += 1) {
          const batch = await listCampaignContacts(
            duplicateFrom,
            { page, limit: pageSize, sortBy: "position" },
            controller.signal,
          );
          collected.push(...batch.results);
          if (batch.results.length < pageSize || collected.length >= batch.metadata.totalItems) break;
          if (collected.length >= MAX_CAMPAIGN_CONTACTS) break;
        }
        if (cancelled) return;
        setDraft(draftFromCampaign(source, collected, orgLimit));
      } catch (error) {
        if (!cancelled) setHydrateError(messageOf(error));
      } finally {
        if (!cancelled) setHydrating(false);
      }
    })();

    return () => { cancelled = true; controller.abort(); };
  }, [duplicateFrom, orgLimit]);

  const launch = useCallback(async () => {
    setLaunching(true);
    setLaunchError(null);
    try {
      await createCampaign(buildCreateInput(draft), idempotencyKey);
      router.push("/campaigns");
    } catch (error) {
      setLaunchError(messageOf(error));
      setConfirming(false);
    } finally {
      setLaunching(false);
    }
  }, [createCampaign, draft, idempotencyKey, router]);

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
        <h1 className="font-semibold">{duplicateFrom ? "Duplicate campaign" : "New campaign"}</h1>
        {duplicateFrom && !hydrating && !hydrateError ? (
          <span className="rounded-full border border-teal-500/30 bg-teal-500/10 px-2.5 py-0.5 text-xs text-teal-200">
            Copied settings &middot; nothing is launched until you press Launch
          </span>
        ) : null}
      </div>

      <div className="hide-scrollbar grow overflow-y-auto px-4 py-8">
        {hydrating ? (
          <p className="mx-auto max-w-[500px] rounded-lg border border-zinc-800 bg-white/[0.02] px-4 py-3 text-sm text-white/60">
            Loading the campaign you are copying&hellip;
          </p>
        ) : null}
        {hydrateError ? (
          <div className="mx-auto mb-6 max-w-[500px] rounded-lg border border-rose-900/50 bg-rose-500/5 px-4 py-3 text-sm text-rose-200">
            <p className="font-medium">That campaign could not be loaded.</p>
            <p className="mt-1 text-rose-200/70">{hydrateError}</p>
            <p className="mt-2 text-xs text-rose-200/60">
              You can still build this campaign from scratch below.
            </p>
          </div>
        ) : null}
        <Stepper current={step} />

        <div
          className={cn(
            "mx-auto mt-8 w-full",
            step === 1 ? "max-w-[1160px]" : "max-w-[500px]",
          )}
        >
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
                  is your organization&apos;s concurrency limit, and the server checks it again.
                </p>
              </div>

              <WebhookPanel
                webhook={draft.webhook}
                credentials={serverCredentials.credentials}
                onChange={setWebhook}
                issue={webhookIssue}
              />
            </>
          ) : null}

          {step === 1 ? <ContactsStep draft={draft} onChange={set} /> : null}
          {step === 2 ? (
            <ScheduleStep draft={draft} onChange={set} issue={scheduleIssue} />
          ) : null}

          {launchError ? (
            <p className="mt-5 flex items-start gap-2 rounded-md bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {launchError}
            </p>
          ) : null}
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
          disabled={!canAdvance || launching}
          onClick={() => (step === STEPS.length - 1 ? setConfirming(true) : setStep((s) => s + 1))}
          className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {step === STEPS.length - 1 ? (launching ? "Launching…" : "Launch campaign") : "Next"}
        </button>
      </div>

      {confirming ? (
        <LaunchConfirmation
          draft={draft}
          launching={launching}
          onCancel={() => setConfirming(false)}
          onConfirm={launch}
        />
      ) : null}
    </div>
  );
}

/**
 * The organization's real Assistants, for the caller picker.
 *
 * A small dedicated read rather than the Assistants editor store: the wizard needs a list of
 * ids and names, and pulling in the editor's folders, drafts and dirty tracking to get one
 * would couple this screen to state it never touches.
 */
function useRealAssistants() {
  const [assistants, setAssistants] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    listAssistants(controller.signal)
      .then((rows) => setAssistants(rows.map((row) => ({ id: row.id, name: row.name }))))
      .catch(() => { /* The picker simply shows nothing; the page is still usable. */ });
    return () => controller.abort();
  }, []);
  return assistants;
}

/**
 * Turn the wizard's working state into the create request.
 *
 * The CSV's extra columns become each contact's own `assistantOverrides.variableValues` (or
 * `squadOverrides` for a squad campaign), which is exactly where the platform's existing
 * variable system reads them from. There is no campaign-specific templating anywhere.
 */
export function buildCreateInput(draft: CampaignDraft): CreateCampaignInput {
  const isSquad = draft.caller === "squad";
  const customers: CreateCampaignCustomer[] = draft.contacts.map((contact) => {
    const hasVariables = Object.keys(contact.variableValues).length > 0;
    const overrides = hasVariables ? { variableValues: contact.variableValues } : undefined;
    return {
      number: contact.number,
      // A local-format number remains intentionally local after CSV formatting is removed.
      // The backend's public contract has an explicit switch for this case; omitting it would
      // re-enable E.164 validation and reject a row the preview just told the operator was
      // valid. Numbers beginning with `+` keep the safer default validation.
      ...(contact.number.startsWith("+") ? {} : { numberE164CheckEnabled: false }),
      ...(contact.name ? { name: contact.name } : {}),
      ...(overrides ? (isSquad ? { squadOverrides: overrides } : { assistantOverrides: overrides }) : {}),
    };
  });

  const scheduled = draft.scheduleMode === "later";
  const earliestAt = scheduled ? zonedLocalToIso(draft.startAt, draft.timezone) : null;
  const latestAt = scheduled ? zonedLocalToIso(draft.endAt, draft.timezone) : null;

  const webhook = draft.webhook;
  const hasServer = webhook.serverUrl.trim() !== "";
  // The shared header editor calls the field `key`; the API calls it a header name. Mapped
  // here rather than renaming the editor, which several other settings screens also use.
  const headers = Object.fromEntries(
    webhook.headers.filter((header) => header.key.trim() !== "").map((header) => [header.key, header.value]),
  );

  return {
    name: draft.name.trim(),
    ...(isSquad ? { squadId: draft.callerId } : { assistantId: draft.callerId }),
    phoneNumberId: draft.phoneNumberId,
    customers,
    maxConcurrency: draft.maxConcurrency,
    ...(earliestAt ? { schedulePlan: { earliestAt, ...(latestAt ? { latestAt } : {}) } } : {}),
    ...callTimeWindowOf(draft),
    ...(hasServer
      ? {
          server: {
            url: webhook.serverUrl.trim(),
            timeoutSeconds: webhook.timeout,
            ...(webhook.credentialId !== "none" ? { credentialId: webhook.credentialId } : {}),
            staticIpAddressesEnabled: webhook.staticIps,
            ...(Object.keys(headers).length ? { headers } : {}),
          },
          // Presence is the opt-in, so the plan is sent only when the toggle is on.
          ...(webhook.preDialWebhook ? { predialPlan: { enabled: true } } : {}),
          ...(webhook.serverMessages
            ? {
                serverMessages: [
                  "campaign.started", "campaign.cancelled", "campaign.ended", "campaign.archived",
                  "contact.dispatched", "contact.completed", "contact.failed",
                  "contact.skipped", "contact.predial-failed",
                ] as CreateCampaignInput["serverMessages"],
              }
            : {}),
        }
      : {}),
    // Lineage only. The request above is already the whole campaign, and the dashboard
    // route copies nothing from this id -- so what the operator switched off stays off.
    ...(draft.duplicatedFromCampaignId ? { duplicatedFromCampaignId: draft.duplicatedFromCampaignId } : {}),
  };
}

/**
 * A header with a name and no value, or null when every header is complete.
 *
 * The API drops a header whose value is empty rather than storing it, so launching with one
 * would produce a webhook that silently lacks the header -- usually its authentication.
 * This comes up on every duplicate, because header values are write-only and come back
 * blank: the operator has to retype each secret or remove the header, and the wizard says
 * so instead of launching without it.
 */
export function webhookProblem(draft: CampaignDraft): string | null {
  if (draft.webhook.serverUrl.trim() === "") return null;
  const blank = draft.webhook.headers.find((header) => header.key.trim() !== "" && header.value === "");
  return blank ? `Enter a value for the ${blank.key.trim()} header, or remove it.` : null;
}

/**
 * The campaign's calling hours as the API takes them, or nothing when they are off. A copied
 * campaign whose window has several ranges is sent back exactly as it came.
 */
function callTimeWindowOf(draft: CampaignDraft): Pick<CreateCampaignInput, "callTimeWindow"> {
  const hours = draft.callHours;
  if (!hours.enabled) return {};
  if (hours.raw) return { callTimeWindow: hours.raw };
  const start = clockToMinutes(hours.start);
  const end = clockToMinutes(hours.end);
  if (start === null || end === null) return {};
  return {
    callTimeWindow: {
      windows: [{ start, end }],
      timezone: draft.timezone,
      // Every day is the API's default; sending all seven would say the same thing at more length.
      ...(hours.days.length < WEEKDAYS.length ? { days: WEEKDAYS.filter((day) => hours.days.includes(day)) } : {}),
    },
  };
}

/** What is wrong with the calling hours, in a sentence, or null when nothing is. */
export function callHoursProblem(draft: CampaignDraft): string | null {
  const hours = draft.callHours;
  if (!hours.enabled || hours.raw) return null;
  const start = clockToMinutes(hours.start);
  const end = clockToMinutes(hours.end);
  if (start === null || end === null) return "Choose when calling starts and stops each day.";
  if (end <= start) return "Calling must stop after it starts. For hours past midnight, use the API with two windows.";
  if (hours.days.length === 0) return "Choose at least one day to call on.";
  return null;
}

/** What is wrong with the schedule, in a sentence, or null when nothing is. */
export function scheduleProblem(draft: CampaignDraft): string | null {
  const hours = callHoursProblem(draft);
  if (hours) return hours;
  if (draft.scheduleMode !== "later") return null;
  if (!draft.startAt) return "Choose when the campaign should start.";

  const start = zonedLocalToIso(draft.startAt, draft.timezone);
  if (!start) return "That start time could not be read.";
  const startMs = new Date(start).getTime();
  if (startMs <= Date.now()) return "The start time must be in the future.";

  const horizon = Date.now() + MAX_SCHEDULE_DAYS_AHEAD * 24 * 60 * 60 * 1000;
  if (startMs > horizon) return `Campaigns can be scheduled up to ${MAX_SCHEDULE_DAYS_AHEAD} days ahead.`;

  if (draft.endAt) {
    const end = zonedLocalToIso(draft.endAt, draft.timezone);
    if (!end) return "That end time could not be read.";
    if (new Date(end).getTime() <= startMs) return "The end of the calling window must be after its start.";
  }
  return null;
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
  issue,
}: {
  webhook: CampaignWebhook;
  /** Non-secret picker options only. */
  credentials: { id: string; name: string }[];
  onChange: <K extends keyof CampaignWebhook>(key: K, value: CampaignWebhook[K]) => void;
  /** Something that blocks Next. Held open while present: a collapsed panel would hide it. */
  issue: string | null;
}) {
  const [userOpen, setOpen] = useState(false);
  const open = userOpen || issue !== null;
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
          {issue ? (
            <p role="alert" className="mt-3 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-300/90">
              {issue}
            </p>
          ) : null}

          <StaticIpRow
            on={webhook.staticIps}
            onChange={(v) => onChange("staticIps", v)}
            toggle={({ on, onChange: change }) => (
              <Toggle on={on} onChange={change} label="Static IP Addresses" />
            )}
          />

          <GatedToggle
            title="Pre-dial webhook"
            description="Called before each contact is dialed to check whether the contact is eligible. Contacts are skipped when the webhook marks them ineligible, and are recorded as pre-dial failed when it can't be reached — no call is ever placed on an unclear answer."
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
 * Step 2: the audience.
 *
 * CSV upload with a complete, paginated audience table on the right, or manual entry. Pagination
 * keeps a ten-thousand-contact campaign responsive while every imported row and dynamic column
 * remains inspectable before launch.
 */
function ContactsStep({
  draft,
  onChange,
}: {
  draft: CampaignDraft;
  onChange: <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => void;
}) {
  const [mode, setMode] = useState<"csv" | "manual">("csv");
  const [errors, setErrors] = useState<ParsedCsvError[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [audiencePage, setAudiencePage] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const [manualNumber, setManualNumber] = useState("");
  const [manualName, setManualName] = useState("");

  const ingest = useCallback(async (file: File) => {
    setFileName(file.name);
    setAudiencePage(0);
    if (file.size > MAX_CAMPAIGN_CSV_BYTES) {
      setErrors([{ message: `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 5 MB.` }]);
      onChange("contacts", []);
      onChange("variableHeaders", []);
      return;
    }
    const parsed = parseContactsCsv(await file.text());
    setErrors(parsed.errors);
    onChange("contacts", contactsFromCsv(parsed.rows));
    onChange("variableHeaders", parsed.variableHeaders);
  }, [onChange]);

  const addManual = () => {
    const number = normalizeNumber(manualNumber);
    if (number === "") return;
    onChange("contacts", [
      ...draft.contacts,
      { id: crypto.randomUUID(), number, name: manualName.trim(), variableValues: {} },
    ]);
    setManualNumber("");
    setManualName("");
  };

  const removeContact = (contactId: string) => {
    const contacts = draft.contacts.filter((contact) => contact.id !== contactId);
    onChange("contacts", contacts);
    setAudiencePage((page) => Math.min(page, Math.max(0, Math.ceil(contacts.length / 100) - 1)));
  };

  const downloadTemplate = () => {
    const blob = new Blob([CSV_TEMPLATE], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "acalys-campaign-contacts.csv";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={cn("grid gap-6", draft.contacts.length > 0 && "lg:grid-cols-[minmax(320px,420px)_minmax(0,1fr)]")}>
      <div className="min-w-0">
      <div className="flex gap-0">
        {(["csv", "manual"] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={mode === option}
            onClick={() => setMode(option)}
            className={cn(
              "h-9 flex-1 cursor-pointer text-sm transition-colors first:rounded-l-md last:rounded-r-md",
              mode === option
                ? "bg-teal-600/25 text-teal-200"
                : "bg-neutral-900 text-white/70 hover:bg-zinc-800",
            )}
          >
            {option === "csv" ? "CSV Upload" : "Manual Add"}
          </button>
        ))}
      </div>

      {mode === "csv" ? (
        <>
          <div
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void ingest(file);
            }}
            className={cn(
              "mt-5 flex flex-col items-center rounded-lg border border-dashed px-6 py-8 text-center transition-colors",
              dragging ? "border-teal-500/60 bg-teal-500/5" : "border-zinc-800",
            )}
          >
            <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-zinc-800/70">
              <Upload className="h-5 w-5 text-white/45" />
            </span>
            <p className="mt-4 text-sm text-white/80">Drop a CSV here, or</p>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="mt-3 h-9 cursor-pointer rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
            >
              Choose a file
            </button>
            <input
              ref={inputRef}
              type="file"
              accept=".csv,text/csv"
              aria-label="Upload contacts CSV"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void ingest(file);
                e.target.value = "";
              }}
            />
            <p className="mt-4 text-xs leading-5 text-white/45">
              A <span className="font-mono text-white/70">number</span> column is required.{" "}
              <span className="font-mono text-white/70">name</span> is optional, and every other
              column becomes a dynamic variable for that contact. Up to{" "}
              {MAX_CAMPAIGN_CONTACTS.toLocaleString()} rows, 5 MB.
            </p>
            <button
              type="button"
              onClick={downloadTemplate}
              className="mt-3 flex cursor-pointer items-center gap-1.5 text-xs text-teal-400 transition-colors hover:text-teal-300 hover:underline"
            >
              <Download className="h-3.5 w-3.5" />
              Download template
            </button>
          </div>

          {fileName ? (
            <p className="mt-3 flex items-center gap-2 text-xs text-white/50">
              <span className="truncate font-mono">{fileName}</span>
              {draft.contacts.length > 0 ? (
                <span className="shrink-0 rounded-full bg-teal-500/10 px-2 py-0.5 text-teal-300">
                  {draft.contacts.length.toLocaleString()} valid
                </span>
              ) : null}
            </p>
          ) : null}

          {errors.length > 0 ? (
            <div className="mt-3 rounded-md bg-rose-500/10 px-3 py-2.5">
              <p className="flex items-center gap-1.5 text-xs font-medium text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                {errors.length} row{errors.length === 1 ? "" : "s"} could not be read
              </p>
              <ul className="mt-2 space-y-1">
                {/* Bounded: a broken file can produce ten thousand of these. */}
                {errors.slice(0, 8).map((error, index) => (
                  <li key={index} className="text-xs leading-5 text-rose-300/80">{error.message}</li>
                ))}
                {errors.length > 8 ? (
                  <li className="text-xs text-rose-300/60">…and {errors.length - 8} more.</li>
                ) : null}
              </ul>
            </div>
          ) : null}

          {draft.variableHeaders.length > 0 ? (
            <p className="mt-3 text-xs leading-5 text-white/45">
              Dynamic variables:{" "}
              {draft.variableHeaders.map((header) => (
                <span key={header} className="mr-1.5 rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-white/70">
                  {header}
                </span>
              ))}
            </p>
          ) : null}
        </>
      ) : (
        <div className="mt-5 flex gap-2">
          <input
            value={manualNumber}
            onChange={(e) => setManualNumber(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addManual(); }}
            placeholder="+14155551234"
            aria-label="Contact phone number"
            className={cn(WEBHOOK_INPUT, "flex-1")}
          />
          <input
            value={manualName}
            onChange={(e) => setManualName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addManual(); }}
            placeholder="Name (optional)"
            aria-label="Contact name"
            className={cn(WEBHOOK_INPUT, "flex-1")}
          />
          <button
            type="button"
            onClick={addManual}
            className="h-9 shrink-0 cursor-pointer rounded-md border border-zinc-800 bg-neutral-900 px-3.5 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            Add
          </button>
        </div>
      )}

        {draft.contacts.length === 0 ? (
        <p className="mt-5 rounded-lg border border-dashed border-zinc-800 py-8 text-center text-sm text-white/40">
          No contacts added yet
        </p>
        ) : null}
      </div>

      {draft.contacts.length > 0 ? (
        <AudienceTable
          contacts={draft.contacts}
          variableHeaders={draft.variableHeaders}
          page={audiencePage}
          onPageChange={setAudiencePage}
          onRemove={removeContact}
          onClear={() => {
            onChange("contacts", []);
            onChange("variableHeaders", []);
            setErrors([]);
            setFileName(null);
            setAudiencePage(0);
          }}
        />
      ) : null}
    </div>
  );
}

const AUDIENCE_PAGE_SIZE = 100;

function AudienceTable({
  contacts,
  variableHeaders,
  page,
  onPageChange,
  onRemove,
  onClear,
}: {
  contacts: CampaignDraft["contacts"];
  variableHeaders: string[];
  page: number;
  onPageChange: (page: number) => void;
  onRemove: (contactId: string) => void;
  onClear: () => void;
}) {
  const pageCount = Math.ceil(contacts.length / AUDIENCE_PAGE_SIZE);
  const safePage = Math.min(page, pageCount - 1);
  const first = safePage * AUDIENCE_PAGE_SIZE;
  const visible = contacts.slice(first, first + AUDIENCE_PAGE_SIZE);

  return (
    <aside
      aria-label="Complete contact list"
      className="min-w-0 overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900"
    >
      <div className="flex items-center justify-between gap-4 border-b border-zinc-800 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-white">Audience</h2>
          <p className="mt-0.5 text-xs text-white/45">
            {contacts.length.toLocaleString()} contact{contacts.length === 1 ? "" : "s"} · complete imported list
          </p>
        </div>
        <button
          type="button"
          onClick={onClear}
          className="shrink-0 cursor-pointer text-xs text-white/45 transition-colors hover:text-rose-300"
        >
          Clear all
        </button>
      </div>

      <div className="max-h-[520px] overflow-auto">
        <table className="w-full min-w-max border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-zinc-900 text-white/45">
            <tr>
              <th scope="col" className="border-b border-zinc-800 px-3 py-2.5 font-medium">#</th>
              <th scope="col" className="border-b border-zinc-800 px-3 py-2.5 font-medium">Number</th>
              <th scope="col" className="border-b border-zinc-800 px-3 py-2.5 font-medium">Name</th>
              {variableHeaders.map((header) => (
                <th key={header} scope="col" className="border-b border-zinc-800 px-3 py-2.5 font-mono font-medium">
                  {header}
                </th>
              ))}
              <th scope="col" className="border-b border-zinc-800 px-3 py-2.5 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((contact, index) => (
              <tr key={contact.id} className="border-b border-zinc-800/70 last:border-0 hover:bg-white/[0.025]">
                <td className="px-3 py-2.5 tabular-nums text-white/30">{first + index + 1}</td>
                <td className="px-3 py-2.5 font-mono text-white/85">{contact.number}</td>
                <td className="max-w-48 truncate px-3 py-2.5 text-white/55">{contact.name || "—"}</td>
                {variableHeaders.map((header) => (
                  <td key={header} className="max-w-48 truncate px-3 py-2.5 text-white/55">
                    {contact.variableValues[header] || "—"}
                  </td>
                ))}
                <td className="px-2 py-1.5">
                  <button
                    type="button"
                    aria-label={`Remove ${contact.number}`}
                    onClick={() => onRemove(contact.id)}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/35 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-4 py-3 text-xs text-white/45">
        <span className="tabular-nums">
          {first + 1}–{Math.min(first + AUDIENCE_PAGE_SIZE, contacts.length)} of {contacts.length.toLocaleString()}
        </span>
        <div className="flex items-center gap-2">
          <span className="tabular-nums">Page {safePage + 1} of {pageCount}</span>
          <button
            type="button"
            aria-label="Previous audience page"
            disabled={safePage === 0}
            onClick={() => onPageChange(safePage - 1)}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-zinc-800 text-white/60 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Next audience page"
            disabled={safePage === pageCount - 1}
            onClick={() => onPageChange(safePage + 1)}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-zinc-800 text-white/60 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </aside>
  );
}

/** Step 3: start now, or pick a window in a named timezone. */
function ScheduleStep({
  draft,
  onChange,
  issue,
}: {
  draft: CampaignDraft;
  onChange: <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => void;
  issue: string | null;
}) {
  const zones = useMemo(() => timezoneOptions(draft.timezone), [draft.timezone]);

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

      {draft.scheduleMode === "later" || draft.callHours.enabled ? (
        <div className="mt-5">
          <span className="mb-2 block text-sm font-medium text-white">Timezone</span>
          <FilterSelect
            value={draft.timezone}
            options={zones}
            placeholder="Timezone"
            clearable={false}
            triggerClassName="h-10"
            onChange={(v) => {
              // A copied multi-range window names its own zone; changing the zone edits the hours.
              if (!v) return;
              onChange("timezone", v);
              if (draft.callHours.raw) onChange("callHours", { ...draft.callHours, raw: undefined });
            }}
          />
          <p className="mt-2 text-xs leading-5 text-white/45">
            The schedule and calling hours are interpreted in this timezone. Acalys stores the exact
            instants and decides eligibility from its own clock.
          </p>
        </div>
      ) : null}

      {draft.scheduleMode === "later" ? (
        <>

          <div className="mt-5 grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="campaign-start" className="mb-2 block text-sm font-medium text-white">
                Start
              </label>
              <input
                id="campaign-start"
                type="datetime-local"
                // 15-minute increments: a calling window is a business decision, not a stopwatch.
                step={900}
                value={draft.startAt}
                onChange={(e) => onChange("startAt", e.target.value)}
                className={WEBHOOK_INPUT}
              />
            </div>
            <div>
              <label htmlFor="campaign-end" className="mb-2 block text-sm font-medium text-white">
                End (optional)
              </label>
              <input
                id="campaign-end"
                type="datetime-local"
                step={900}
                min={draft.startAt || undefined}
                value={draft.endAt}
                onChange={(e) => onChange("endAt", e.target.value)}
                className={WEBHOOK_INPUT}
              />
            </div>
          </div>

        </>
      ) : null}

      <CallHoursSection draft={draft} onChange={onChange} />

      {issue ? (
        <p className="mt-3 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-300/90">{issue}</p>
      ) : null}

      <div className="mt-6 rounded-lg border border-zinc-800 bg-white/[0.02] p-4 text-sm">
        <p className="font-medium text-white">Ready to launch</p>
        <p className="mt-1 text-white/50">
          {draft.contacts.length.toLocaleString()} contact{draft.contacts.length === 1 ? "" : "s"} ·{" "}
          {draft.maxConcurrency} concurrent call
          {draft.maxConcurrency === 1 ? "" : "s"}
        </p>
      </div>
    </>
  );
}

/**
 * Daily calling hours: contacts are dialled only inside them, in the campaign's timezone, and
 * wait otherwise. Stated plainly as the campaign's schedule, not as legal compliance -- Acalys
 * does not know each person's own time zone.
 */
function CallHoursSection({
  draft,
  onChange,
}: {
  draft: CampaignDraft;
  onChange: <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => void;
}) {
  const hours = draft.callHours;
  // Any edit here replaces a copied multi-range window with what the form shows.
  const set = (next: Partial<CampaignDraft["callHours"]>) => onChange("callHours", { ...hours, ...next, raw: undefined });
  return (
    <div className="mt-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <span className="block text-sm font-medium text-white">Calling hours</span>
          <span className="block text-xs text-white/45">Only call during set hours, in the timezone above.</span>
        </div>
        <Toggle on={hours.enabled} onChange={(on) => onChange("callHours", { ...hours, enabled: on })} label="Calling hours" />
      </div>
      {hours.enabled ? (
        <>
          {hours.raw ? (
            <p className="mt-3 text-xs text-white/50">
              Copied with {hours.raw.windows.length} calling ranges, kept as configured. Editing the hours below replaces them.
            </p>
          ) : null}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="campaign-hours-start" className="mb-2 block text-sm font-medium text-white">From</label>
              <input id="campaign-hours-start" type="time" step={900} value={hours.start}
                onChange={(e) => set({ start: e.target.value })} className={WEBHOOK_INPUT} />
            </div>
            <div>
              <label htmlFor="campaign-hours-end" className="mb-2 block text-sm font-medium text-white">Until</label>
              <input id="campaign-hours-end" type="time" step={900} value={hours.end}
                onChange={(e) => set({ end: e.target.value })} className={WEBHOOK_INPUT} />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Calling days">
            {WEEKDAYS.map((day) => {
              const on = hours.days.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={on}
                  onClick={() => set({ days: on ? hours.days.filter((d) => d !== day) : [...hours.days, day] })}
                  className={cn(
                    "h-8 cursor-pointer rounded-md border px-2.5 text-xs transition-colors",
                    on ? "border-teal-500/40 bg-teal-500/10 text-teal-300" : "border-zinc-800 text-white/60 hover:border-zinc-700",
                  )}
                >
                  {day.slice(0, 3)}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-xs leading-5 text-white/45">
            Contacts outside these hours wait and are called when they open. This is your schedule, not a
            legal check: Acalys does not know each contact&apos;s own time zone, so calling-hour rules where
            your contacts live remain yours to follow.
          </p>
        </>
      ) : null}
    </div>
  );
}

/**
 * The last thing between an operator and ten thousand phone calls.
 *
 * A campaign cannot be edited, paused or partially undone -- cancelling stops contacts that
 * have not been dialed and nothing more. That is worth one deliberate confirmation, and the
 * confirmation states the two numbers that matter rather than asking "are you sure?".
 */
function LaunchConfirmation({
  draft,
  launching,
  onCancel,
  onConfirm,
}: {
  draft: CampaignDraft;
  launching: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const scheduled = draft.scheduleMode === "later";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Confirm campaign launch"
        className="w-full max-w-[420px] rounded-lg border border-zinc-800 bg-neutral-900 p-5"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-semibold text-white">
            {scheduled ? "Schedule this campaign?" : "Launch this campaign?"}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-sm leading-6 text-white/60">
          Acalys will call{" "}
          <span className="font-medium text-white">
            {draft.contacts.length.toLocaleString()} contact{draft.contacts.length === 1 ? "" : "s"}
          </span>
          , up to {draft.maxConcurrency} at a time
          {scheduled ? ", starting at the time you chose" : ", starting now"}.
        </p>
        <p className="mt-2 text-sm leading-6 text-white/45">
          A campaign can&apos;t be edited after it&apos;s created. You can cancel it, which stops
          contacts that haven&apos;t been dialed yet — calls already in progress finish normally.
        </p>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 cursor-pointer rounded-md border border-zinc-800 px-4 text-sm text-white/85 transition-colors hover:bg-zinc-800"
          >
            Back
          </button>
          <button
            type="button"
            disabled={launching}
            onClick={onConfirm}
            className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {launching ? "Launching…" : scheduled ? "Schedule campaign" : "Launch campaign"}
          </button>
        </div>
      </div>
    </div>
  );
}
