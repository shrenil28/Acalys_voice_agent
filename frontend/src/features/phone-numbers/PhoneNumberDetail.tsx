"use client";

/**
 * A saved phone number: what it is, what answers it, and where Acalys reports on the call.
 *
 * ## Why edits are staged rather than saved per keystroke
 *
 * The registration is guarded by an If-Match revision, so every save is a compare-and-set
 * against the version this pane loaded. Saving each field as it changes would fire a request
 * per character, and the second one would race the revision the first returned. Edits are
 * collected here and sent as one patch, which is also what makes "Reset" meaningful.
 *
 * ## Why a header value is never shown
 *
 * Header values are write-only at the API: a read returns "" because the stored value is
 * encrypted and never echoed. A blank value on save therefore means KEEP the stored one, and
 * the field says so rather than looking empty and untrusted.
 */

import { useEffect, useMemo, useState } from "react";
import {
  ExternalLink,
  Globe,
  List,
  Lock,
  Network,
  Phone,
  Plus,
  Tag,
  Timer,
  Trash2,
  Unplug,
  Users,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AcalysApiError } from "@/lib/api/client";
import { Dropdown, Field, Slider, Toggle } from "../assistants/panel-primitives";
import { useCredentials } from "../assistants/use-credentials";
import { PhoneNumbersIcon } from "@/components/dashboard/icons";
import { formatLogTime } from "../logs/log-cells";
import { phoneProviderDef } from "./phone-number-providers";
import { telephonyBanner, type TelephonyBanner } from "./phone-number-telephony";
import { routingDetails } from "./phone-number-routing";
import { useInboundTargets } from "./use-inbound-targets";
import { NumberMessages } from "./NumberMessages";
import { NumberMessagingCompliance } from "./NumberMessagingCompliance";
import {
  fetchProviderCatalog,
  type PhoneNumberProviderCapabilities,
} from "@/lib/api/catalog";
import type {
  AcalysPhoneNumber,
  PhoneNumberInboundTarget,
  PhoneNumberPatch,
  PhoneNumberServerHeader,
} from "@/types/acalys-phone-number";
import { TOOL_CALLS_RUNTIME_MESSAGE } from "@/types/acalys-phone-number";

/** The option that means "send no Authorization header", distinct from any real credential. */
const NO_CREDENTIAL = "none";
/** The option that means "nothing answers this number", distinct from any real target. */
const NO_TARGET = "none";

const INPUT_CLASS =
  "w-full rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 focus-visible:border-teal-500";

type Draft = {
  label: string;
  smsEnabled: boolean;
  target: PhoneNumberInboundTarget;
  fallbackDestination: string;
  url: string;
  timeoutSeconds: number;
  credentialId: string | null;
  headers: PhoneNumberServerHeader[];
  receivesToolCalls: boolean;
};

function draftOf(number: AcalysPhoneNumber): Draft {
  return {
    label: number.label,
    smsEnabled: number.smsEnabled,
    target: number.inboundTarget,
    fallbackDestination: number.fallbackDestination,
    url: number.server.url,
    timeoutSeconds: number.server.timeoutSeconds,
    credentialId: number.server.credentialId,
    headers: number.server.headers.map((header) => ({ ...header })),
    receivesToolCalls: (number.server.messages ?? []).includes(TOOL_CALLS_RUNTIME_MESSAGE),
  };
}

/**
 * Only what actually changed.
 *
 * Sending the whole draft would make every save a full overwrite, so two people editing
 * different sections would silently undo each other even though the revision check passed --
 * the second save would carry the first's stale values for the fields it never touched.
 */
function patchOf(number: AcalysPhoneNumber, draft: Draft): PhoneNumberPatch {
  const patch: PhoneNumberPatch = {};
  if (draft.label !== number.label) patch.label = draft.label;
  if (draft.smsEnabled !== number.smsEnabled) patch.smsEnabled = draft.smsEnabled;
  if (JSON.stringify(draft.target) !== JSON.stringify(number.inboundTarget)) patch.inboundTarget = draft.target;
  if (draft.fallbackDestination !== number.fallbackDestination) {
    patch.fallbackDestination = draft.fallbackDestination;
  }

  const server: NonNullable<PhoneNumberPatch["server"]> = {};
  if (draft.url !== number.server.url) server.url = draft.url;
  if (draft.timeoutSeconds !== number.server.timeoutSeconds) server.timeoutSeconds = draft.timeoutSeconds;
  if (draft.credentialId !== number.server.credentialId) server.credentialId = draft.credentialId;
  // Header edits are sent whole: the list is ordered, and a positional diff would have to
  // describe a reorder, which is exactly the kind of patch that gets applied out of order.
  if (JSON.stringify(draft.headers) !== JSON.stringify(number.server.headers)) server.headers = draft.headers;
  const savedMessages = number.server.messages ?? [];
  if (draft.receivesToolCalls !== savedMessages.includes(TOOL_CALLS_RUNTIME_MESSAGE)) {
    // Only the tool-call subscription changes; any other subscription the number holds is kept.
    const others = savedMessages.filter((type) => type !== TOOL_CALLS_RUNTIME_MESSAGE);
    server.messages = draft.receivesToolCalls ? [...others, TOOL_CALLS_RUNTIME_MESSAGE] : others;
  }
  if (Object.keys(server).length > 0) patch.server = server;

  return patch;
}

/** One class list per tone, so the banner reads as the same component in every state. */
const TELEPHONY_TONE: Record<TelephonyBanner["tone"], string> = {
  neutral: "border-zinc-800 text-zinc-400",
  pending: "border-sky-500/30 bg-sky-500/5 text-sky-200",
  ready: "border-emerald-500/30 bg-emerald-500/5 text-emerald-200",
  action: "border-amber-500/30 bg-amber-500/5 text-amber-200",
  error: "border-rose-500/30 bg-rose-500/5 text-rose-200",
};

export function PhoneNumberDetail({
  number,
  disabled,
  onSave,
  onDelete,
}: {
  number: AcalysPhoneNumber;
  disabled: boolean;
  onSave: (patch: PhoneNumberPatch) => Promise<void>;
  onDelete: () => void;
}) {
  const def = phoneProviderDef(number.provider);
  const [draft, setDraft] = useState<Draft>(() => draftOf(number));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerCapabilities, setProviderCapabilities] =
    useState<PhoneNumberProviderCapabilities | null>(null);
  const credentials = useCredentials();
  const targets = useInboundTargets();

  // A save returns the new revision, and the pane must follow it: editing on against a stale
  // revision would fail the next If-Match with nothing on screen explaining why.
  useEffect(() => { setDraft(draftOf(number)); }, [number]);

  useEffect(() => {
    const controller = new AbortController();
    setProviderCapabilities(null);
    fetchProviderCatalog({ kind: "phone" }, controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      const row = rows.find((candidate) =>
        candidate.kind === "phone" && candidate.key === number.provider);
      // Missing, malformed or unavailable catalogue data fails closed. This pane must never
      // resurrect an operation the registration modal correctly refused to advertise.
      setProviderCapabilities(row?.phoneNumberCapabilities ?? null);
    }).catch(() => {
      if (!controller.signal.aborted) setProviderCapabilities(null);
    });
    return () => controller.abort();
  }, [number.provider]);

  const patch = useMemo(() => patchOf(number, draft), [number, draft]);
  const dirty = Object.keys(patch).length > 0;
  const edit = (change: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...change }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
    } catch (cause) {
      setError(fieldMessage(cause) ?? (cause instanceof Error ? cause.message : "Could not save this phone number."));
    } finally {
      setSaving(false);
    }
  };

  const targetValue =
    draft.target.kind === "assistant" ? draft.target.assistantId
      : draft.target.kind === "squad" ? draft.target.squadId
        : NO_TARGET;

  /**
   * A target that is stored but not offered still has to be shown.
   *
   * Assistants and Squads are soft-deleted, so a number can keep a binding to one that no
   * longer appears in any list -- deliberately, because the alternative is a number that
   * silently stops answering with nothing connecting it to the deletion. Rendering only the
   * loaded options would show that number as "Not routed", which is the opposite of true: it
   * IS routed, at something that can no longer take the call.
   */
  const targetOptions = useMemo(() => {
    const options = [
      { value: NO_TARGET, label: "Not routed" },
      ...targets.assistants.map((item) => ({ value: item.id, label: `${item.name} · Assistant` })),
      ...targets.squads.map((item) => ({ value: item.id, label: `${item.name} · Squad` })),
    ];
    const known = options.some((option) => option.value === targetValue);
    // Not while the lists are still empty: that is "loading", not "missing".
    const loaded = targets.assistants.length > 0 || targets.squads.length > 0 || targets.error !== null;
    if (!known && loaded) {
      options.push({ value: targetValue, label: `Unavailable — ${targetValue}` });
    }
    return options;
  }, [targets, targetValue]);

  const unavailableTarget =
    targetValue !== NO_TARGET
    && (targets.assistants.length > 0 || targets.squads.length > 0 || targets.error !== null)
    && !targets.assistants.some((item) => item.id === targetValue)
    && !targets.squads.some((item) => item.id === targetValue);

  /** Same reasoning for a credential that has since been deleted or revoked. */
  const credentialOptions = useMemo(() => {
    const options = [
      { value: NO_CREDENTIAL, label: "No authentication" },
      ...credentials.items.map((item) => ({ value: item.id, label: item.name })),
    ];
    const current = draft.credentialId;
    if (current !== null && !options.some((option) => option.value === current) && credentials.items.length > 0) {
      options.push({ value: current, label: `Unavailable — ${current}` });
    }
    return options;
  }, [credentials.items, draft.credentialId]);

  const telephony = telephonyBanner(number.telephony);
  const routing = routingDetails(number.provider, number.telephony);

  return (
    <div className="hide-scrollbar grow overflow-y-auto p-6">
      <div className="mx-auto w-full max-w-[760px] space-y-5 pb-24">
        <div className="flex items-start gap-3">
          <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border", def.badge)}>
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
            disabled={disabled || saving}
            onClick={onDelete}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>

        {/*
          * Reachability, which is a different fact from registration.
          *
          * `number.status` says whether Acalys holds this number's credentials. It said nothing
          * about whether the provider actually delivers calls here -- and that failure is
          * silent from the customer's side: no request arrives, nothing logs, and all they see
          * is a phone that does not ring. Acalys now configures the provider itself, so this
          * banner reports what it observed rather than restating the registration state.
          */}
        <p
          role="status"
          className={cn(
            "rounded-lg border p-4 text-sm",
            TELEPHONY_TONE[telephony.tone],
          )}
        >
          <span className="font-medium">{telephony.headline}</span>
          {" — "}
          {telephony.detail}
        </p>

        {routing && (
          <Section title={routing.title} description={routing.description}>
            {routing.rows.map((row) => (
              <Field key={row.label} icon={<Network className="h-4 w-4" />} title={row.label} description="">
                <input
                  value={row.value}
                  readOnly
                  aria-label={row.label}
                  onFocus={(event) => event.currentTarget.select()}
                  className={cn(INPUT_CLASS, "font-mono text-white/70")}
                />
              </Field>
            ))}
          </Section>
        )}

        <Section title="Phone Number Details" description="Give your phone number a descriptive name to help identify it in your list.">
          <Field icon={<Tag className="h-4 w-4" />} title="Phone Number Label" description="A friendly name to help you identify this number in your list.">
            <input
              value={draft.label}
              disabled={disabled}
              onChange={(e) => edit({ label: e.target.value })}
              placeholder="Unlabeled"
              aria-label="Phone Number Label"
              className={INPUT_CLASS}
            />
          </Field>

          <Field icon={<Network className="h-4 w-4" />} title="Provider" description="The carrier this number is provisioned through. Set at creation time.">
            <input
              value={def.shortLabel}
              readOnly
              aria-label="Provider"
              className={cn(INPUT_CLASS, "cursor-not-allowed text-white/50")}
            />
          </Field>

          {/* Offered from the number's own SMS capability (provider, country, sender class) and
              the deployment's catalogue, never from the provider's name. A number with SMS on can
              always turn it off. */}
          {(providerCapabilities?.sms && number.smsCapability?.available) || number.smsEnabled ? (
            <Field
              icon={<Phone className="h-4 w-4" />}
              title="SMS Enabled"
              description="Enable SMS messaging for this phone number."
              trailing={
                <Toggle
                  on={draft.smsEnabled}
                  label="SMS enabled"
                  onChange={(value) => { if (!disabled) edit({ smsEnabled: value }); }}
                />
              }
            />
          ) : providerCapabilities?.sms || number.smsCapability?.available ? (
            <Field
              icon={<Phone className="h-4 w-4" />}
              title="SMS unavailable"
              description={providerCapabilities?.sms
                ? "Messaging is not available for this number's country or sender type."
                : "Messaging is not certified for this provider in the current deployment."}
            />
          ) : null}
        </Section>

        <Section title="Server URL" description="Where Acalys reports on calls to this number.">
          <Field icon={<Globe className="h-4 w-4" />} title="Server URL" description="Must be a public HTTPS address. Leave empty to report nowhere.">
            <textarea
              value={draft.url}
              disabled={disabled}
              onChange={(e) => edit({ url: e.target.value })}
              rows={2}
              placeholder="https://api.example.com/function"
              aria-label="Server URL"
              className={cn(INPUT_CLASS, "resize-y leading-5")}
            />
          </Field>

          <Field
            icon={<Network className="h-4 w-4" />}
            title="Receive tool calls"
            description="Function Tools on calls through this number send their tool calls here when neither the Tool nor the Assistant has a server for them. Requires a Server URL."
            trailing={
              <Toggle
                on={draft.receivesToolCalls}
                onChange={(on) => { if (!disabled && (draft.url.trim() || !on)) edit({ receivesToolCalls: on }); }}
                label="Receive tool calls"
              />
            }
          />

          <Field icon={<Timer className="h-4 w-4" />} title="Timeout" description="Server request timeout in seconds.">
            <Slider
              ariaLabel="Timeout"
              value={draft.timeoutSeconds}
              min={1}
              max={300}
              step={1}
              onChange={(value) => { if (!disabled) edit({ timeoutSeconds: Math.round(value) }); }}
              minLabel="1 sec"
              maxLabel="300 sec"
              displayValue={String(draft.timeoutSeconds)}
            />
          </Field>
        </Section>

        <Section title="Authorization" description="Configure authentication for API requests.">
          <Field icon={<Lock className="h-4 w-4" />} title="Credential" description="Select a custom credential to authenticate API requests.">
            <Dropdown
              ariaLabel="Credential"
              value={draft.credentialId ?? NO_CREDENTIAL}
              options={credentialOptions}
              onChange={(value) => { if (!disabled) edit({ credentialId: value === NO_CREDENTIAL ? null : value }); }}
            />
            {credentials.items.length === 0 ? (
              <div className="mt-3 flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-8">
                <Lock className="h-6 w-6 text-zinc-600" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-white">
                  {credentials.error ? "Could not load credentials" : "No custom credentials available"}
                </p>
                <p className="mt-1 text-xs text-white/50">
                  {credentials.error ?? "Create a custom credential in Settings to authenticate your API requests."}
                </p>
              </div>
            ) : null}
          </Field>

          <Field
            icon={<List className="h-4 w-4" />}
            title="HTTP Headers"
            description="Custom headers to include in the request."
            trailing={
              <button
                type="button"
                disabled={disabled}
                onClick={() => edit({ headers: [...draft.headers, { name: "", value: "" }] })}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-black/30 px-3 py-1.5 text-sm text-white transition-colors hover:bg-zinc-800/60 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus className="h-4 w-4" />
                Add Header
              </button>
            }
          >
            {draft.headers.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-black/20 px-6 py-8">
                <Unplug className="h-6 w-6 text-zinc-600" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-white">No Headers Configured</p>
                <p className="mt-1 text-xs text-white/50">Use the Add Header button to add your first header.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {draft.headers.map((header, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      value={header.name}
                      disabled={disabled}
                      onChange={(e) => edit({
                        headers: draft.headers.map((row, i) => (i === index ? { ...row, name: e.target.value } : row)),
                      })}
                      placeholder="Header Name"
                      aria-label={`Header ${index + 1} name`}
                      className={cn(INPUT_CLASS, "min-w-0 flex-1")}
                    />
                    <input
                      value={header.value}
                      disabled={disabled}
                      onChange={(e) => edit({
                        headers: draft.headers.map((row, i) => (i === index ? { ...row, value: e.target.value } : row)),
                      })}
                      type="password"
                      // A stored value is never sent back, so an empty box on a saved header
                      // means "unchanged" rather than "empty" -- and the placeholder says so,
                      // because a blank field that silently keeps a secret is worse than one
                      // that explains itself.
                      placeholder={header.name && !header.value ? "Saved — leave blank to keep" : "Value"}
                      aria-label={`Header ${index + 1} value`}
                      className={cn(INPUT_CLASS, "min-w-0 flex-1")}
                    />
                    <button
                      type="button"
                      aria-label={`Delete header ${index + 1}`}
                      disabled={disabled}
                      onClick={() => edit({ headers: draft.headers.filter((_, i) => i !== index) })}
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </Field>

          <Field
            icon={<Network className="h-4 w-4" />}
            title="Static IP Addresses"
            description="Not available yet. Acalys does not operate a fixed egress range, so enabling this would promise a firewall guarantee it cannot keep."
            trailing={
              <span className="shrink-0 rounded-md border border-zinc-800 px-2 py-1 text-xs text-white/50">
                Unavailable
              </span>
            }
          />
        </Section>

        <Section title="Inbound Settings" description="Assign an assistant to handle incoming calls to this phone number.">
          <Field icon={<Phone className="h-4 w-4" />} title="Inbound Phone Number" description="The address callers dial to reach this number.">
            <input
              value={number.number}
              readOnly
              aria-label="Inbound Phone Number"
              className={cn(INPUT_CLASS, "cursor-not-allowed font-mono text-white/70")}
            />
          </Field>

          <Field
            icon={<Users className="h-4 w-4" />}
            title="Answered by"
            // One picker, not two: a number answers with exactly one thing, and two selects
            // would let someone choose an Assistant AND a Squad, then be told at save time
            // that the combination was never allowed.
            description="The Assistant or Squad that answers inbound calls. Unrouted numbers refuse the call rather than answering with a default."
          >
            <Dropdown
              ariaLabel="Answered by"
              value={targetValue}
              options={targetOptions}
              onChange={(value) => {
                if (disabled) return;
                if (value === NO_TARGET) return edit({ target: { kind: "none" } });
                const squad = targets.squads.find((item) => item.id === value);
                edit({ target: squad ? { kind: "squad", squadId: value } : { kind: "assistant", assistantId: value } });
              }}
            />
            {unavailableTarget ? (
              <p className="mt-2 text-xs text-amber-300" role="alert">
                This number is routed to something that no longer exists, so calls to it are refused.
                Choose another target, or set it to Not routed.
              </p>
            ) : null}
            {targets.error ? (
              <p className="mt-2 text-xs text-amber-300" role="alert">{targets.error}</p>
            ) : null}
          </Field>

          <Field
            icon={<ExternalLink className="h-4 w-4" />}
            title="Fallback Destination"
            description="Forward callers here when this number cannot take a call: nothing is routed, the assistant or squad is gone or unpublished, or you are at your call limit. Needs outbound calling enabled, and forwarded minutes count toward your daily outbound limit. Leave empty to refuse the call instead."
          >
            <input
              value={draft.fallbackDestination}
              disabled={disabled}
              onChange={(e) => edit({ fallbackDestination: e.target.value.trim() })}
              placeholder="+15551234567"
              inputMode="tel"
              aria-label="Fallback Destination"
              className={cn(INPUT_CLASS, "font-mono")}
            />
            <p className="mt-1.5 text-xs text-white/45">
              E.164 with the country code, such as +14155551234.
            </p>
          </Field>
        </Section>

        {/* Shown for the number as SAVED: a toggle not yet saved has sent nothing. */}
        {number.smsEnabled ? (
          <Section title="Messaging compliance" description="Whether this number can send texts under Acalys' messaging controls. Recipients who opt out are suppressed for every number in your organization.">
            <NumberMessagingCompliance phoneNumberId={number.id} />
          </Section>
        ) : null}
        {number.smsEnabled ? (
          <Section title="Recent texts" description="The newest texts sent from and received on this number.">
            <NumberMessages phoneNumberId={number.id} />
          </Section>
        ) : null}
      </div>

      <SaveBar
        dirty={dirty}
        saving={saving}
        error={error}
        disabled={disabled}
        onReset={() => { setDraft(draftOf(number)); setError(null); }}
        onSave={() => void save()}
      />
    </div>
  );
}

function Section({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-white/[0.02] p-5">
      <h2 className="text-base font-medium text-white">{title}</h2>
      <p className="mt-1 text-sm text-white/50">{description}</p>
      <div className="mt-5 space-y-6">{children}</div>
    </section>
  );
}

/**
 * Pinned to the bottom of the pane, so a change made at the top of a long form does not have
 * to be scrolled back to before it can be saved.
 */
function SaveBar({
  dirty,
  saving,
  error,
  disabled,
  onReset,
  onSave,
}: {
  dirty: boolean;
  saving: boolean;
  error: string | null;
  disabled: boolean;
  onReset: () => void;
  onSave: () => void;
}) {
  return (
    <div className="sticky bottom-0 -mx-6 -mb-6 border-t border-zinc-800 bg-neutral-900/95 px-6 py-3 backdrop-blur">
      {error ? <p className="mb-2 text-sm text-rose-300" role="alert">{error}</p> : null}
      <div className="mx-auto flex w-full max-w-[760px] items-center justify-between gap-3">
        <p className="text-xs text-white/45">
          {disabled
            ? "This registration cannot be edited yet."
            : dirty
              ? "Unsaved changes."
              : "All changes saved."}
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            disabled={!dirty || saving}
            onClick={onReset}
            className="h-9 cursor-pointer rounded-md px-4 text-sm text-white/60 transition-colors hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            Reset
          </button>
          <button
            type="button"
            disabled={!dirty || saving || disabled}
            onClick={onSave}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The server's own words for the field it refused, when it named one (a 422 per-field detail). */
function fieldMessage(cause: unknown): string | null {
  if (!(cause instanceof AcalysApiError) || cause.status !== 422) return null;
  const details = cause.details;
  if (!details || typeof details !== "object") return null;
  const message = (details as Record<string, unknown>).fallbackDestination;
  return typeof message === "string" && message.length <= 300 ? message : null;
}
