"use client";

/**
 * The "Phone Number Options" dialog.
 *
 * One dialog, six known providers. The server capability catalogue decides which operation is
 * available; unavailable providers remain visible for an honest product inventory but expose
 * no credential fields. The shell is fixed-height with its footer pinned to the bottom, so
 * switching providers never resizes the dialog under the cursor.
 */

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown, Toggle } from "../assistants/panel-primitives";
import { CheckboxField, DocsLink, InfoCard, PhoneField, TextField } from "./phone-number-fields";
import {
  CARRIER_CREDENTIAL_FIELDS,
  credentialFieldValue,
  COUNTRIES,
  isCredentialFieldCarrier,
  PHONE_PROVIDERS,
  phoneProviderDef,
  type Country,
} from "./phone-number-providers";
import type { PhoneNumberImport, PhoneNumberProvider } from "@/types/acalys-phone-number";
import { acalysDocsUrl } from "@/lib/product-links";
import {
  fetchProviderCatalog,
  type PhoneNumberProviderCapabilities,
  type PhoneNumberRegistrationUnavailableReason,
} from "@/lib/api/catalog";
import { messageOf } from "@/lib/api/client";

/** The SIP domain free Acalys SIP URIs are provisioned under. */
const SIP_DOMAIN = "sip.acalys.ai";

/**
 * Every field across all six forms. One flat object keeps the pane's props
 * simple; it's reset whenever the rail switches provider, so values can't leak
 * from one provider's form into another's submission.
 */
type FormState = {
  areaCode: string;
  sipIdentifier: string;
  sipUsername: string;
  sipPassword: string;
  country: Country;
  number: string;
  accountSid: string;
  authToken: string;
  apiKey: string;
  apiSecret: string;
  publicKey: string;
  label: string;
  smsEnabled: boolean;
  allowNonE164: boolean;
  trunkCredential: string;
  /** Values of the declared credential fields of generic-form carriers, by field key. */
  carrier: Record<string, string>;
};

function emptyForm(): FormState {
  return {
    areaCode: "",
    sipIdentifier: "",
    sipUsername: "",
    sipPassword: "",
    country: COUNTRIES[0],
    number: "",
    accountSid: "",
    authToken: "",
    apiKey: "",
    apiSecret: "",
    publicKey: "",
    label: "",
    smsEnabled: false,
    allowNonE164: false,
    trunkCredential: "",
    carrier: {},
  };
}

/** Which fields each provider needs filled before its submit button lights up. */
function canSubmit(provider: PhoneNumberProvider, f: FormState): boolean {
  const filled = (s: string) => s.trim() !== "";
  if (isCredentialFieldCarrier(provider)) {
    return filled(f.number) && CARRIER_CREDENTIAL_FIELDS[provider].every((field) => filled(f.carrier[field.key] ?? ""));
  }
  switch (provider) {
    case "acalys":
      return /^\d{3}$/.test(f.areaCode.trim());
    case "acalys-sip":
      return filled(f.sipIdentifier);
    case "twilio":
      return filled(f.number) && filled(f.accountSid) && filled(f.authToken);
    case "vonage":
      return filled(f.number) && filled(f.apiKey) && filled(f.apiSecret);
    case "telnyx":
      return filled(f.number) && filled(f.apiKey) && filled(f.publicKey);
    case "byo-sip":
      return filled(f.number) && filled(f.trunkCredential);
    // Catalogued, and not importable until the server says so (the form is hidden until then).
    default:
      return false;
  }
}

function toImport(
  provider: PhoneNumberProvider,
  f: FormState,
  capabilities: PhoneNumberProviderCapabilities,
): PhoneNumberImport {
  const common = { number: f.number.trim(), label: f.label.trim() };
  if (isCredentialFieldCarrier(provider)) {
    return {
      ...common,
      provider,
      smsEnabled: false,
      ...Object.fromEntries(CARRIER_CREDENTIAL_FIELDS[provider].map((field) => [field.key, credentialFieldValue(field, f.carrier[field.key] ?? "")])),
    };
  }
  switch (provider) {
    case "twilio": return {
      ...common,
      provider,
      smsEnabled: capabilities.sms && f.smsEnabled,
      accountSid: f.accountSid.trim(),
      authToken: f.authToken,
    };
    case "vonage": return { ...common, provider, apiKey: f.apiKey, apiSecret: f.apiSecret };
    case "telnyx": return {
      ...common,
      provider,
      smsEnabled: false,
      apiKey: f.apiKey.trim(),
      publicKey: f.publicKey.trim(),
    };
    default: throw new Error("This provider needs a provisioning adapter before it can be connected.");
  }
}

function unavailableMessage(reason: PhoneNumberRegistrationUnavailableReason | null | undefined): string {
  switch (reason) {
    case "managed_number_adapter_unavailable":
      return "Managed Acalys numbers are not available in this deployment yet.";
    case "sip_uri_adapter_unavailable":
      return "Acalys SIP URI registration is not available in this deployment yet.";
    case "carrier_adapter_not_certified":
      return "This carrier is listed for compatibility, but its telephony adapter has not passed certification yet.";
    case "sip_trunk_adapter_unavailable":
      return "Bring-your-own SIP trunk registration is not available in this deployment yet.";
    default:
      return "This provider is not enabled for phone-number registration in this deployment.";
  }
}

export function ImportPhoneNumberModal({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (draft: PhoneNumberImport, key: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestKey = useRef<string | null>(null);
  const submitting = useRef(false);
  const [provider, setProvider] = useState<PhoneNumberProvider>("acalys");
  const [form, setForm] = useState<FormState>(emptyForm);
  const [capabilities, setCapabilities] =
    useState<Partial<Record<PhoneNumberProvider, PhoneNumberProviderCapabilities>>>({});
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesReload, setCapabilitiesReload] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    setCapabilitiesLoaded(false);
    setCapabilitiesError(null);
    fetchProviderCatalog({ kind: "phone" }, controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      const next: Partial<Record<PhoneNumberProvider, PhoneNumberProviderCapabilities>> = {};
      for (const definition of PHONE_PROVIDERS) {
        const row = rows.find((candidate) => candidate.kind === "phone" && candidate.key === definition.id);
        if (row?.phoneNumberCapabilities) next[definition.id] = row.phoneNumberCapabilities;
      }
      setCapabilities(next);
      setCapabilitiesLoaded(true);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setCapabilities({});
      setCapabilitiesLoaded(true);
      setCapabilitiesError(messageOf(cause));
    });
    return () => controller.abort();
  }, [capabilitiesReload]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    { if (!busy) { requestKey.current = null; setForm((prev) => ({ ...prev, [key]: value })); } };

  const def = phoneProviderDef(provider);
  const selectedCapabilities = capabilities[provider];
  const supported = selectedCapabilities?.registration.available === true;
  const ready = capabilitiesLoaded && !capabilitiesError && supported && canSubmit(provider, form) && !busy;
  const submit = async () => {
    if (!ready || submitting.current || !selectedCapabilities?.registration.available) return;
    submitting.current = true;
    setBusy(true); setError(null);
    requestKey.current ??= crypto.randomUUID();
    try {
      await onCreate(toImport(provider, form, selectedCapabilities), requestKey.current);
      setForm(emptyForm()); onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not register this number.");
    } finally { submitting.current = false; setBusy(false); }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Phone Number Options"
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in relative flex h-[550px] max-h-full w-full max-w-[1024px] overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex w-[240px] shrink-0 flex-col border-r border-zinc-800 py-6">
          <h2 className="px-6 pb-3 text-[15px] leading-6 text-zinc-400">Phone Number Options</h2>
          <nav aria-label="Phone Number Options" className="hide-scrollbar flex min-h-0 flex-col gap-0.5 overflow-y-auto px-3">
            {PHONE_PROVIDERS.map((p) => {
              const active = p.id === provider;
              const registration = capabilities[p.id]?.registration;
              const availability = capabilitiesLoaded
                ? registration?.available === true ? "Available" : "Unavailable"
                : null;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    if (busy) return;
                    requestKey.current = null; setError(null);
                    setProvider(p.id);
                    // Credentials never carry across providers.
                    setForm(emptyForm());
                  }}
                  className={cn(
                    "cursor-pointer rounded-md border-l-2 px-3 py-2 text-left text-[15px] leading-6 transition-colors",
                    active
                      ? "border-teal-400 bg-teal-500/10 font-medium text-teal-300"
                      : "border-transparent text-white/90 hover:bg-white/5",
                  )}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span>{p.navLabel}</span>
                    {availability ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "text-[10px] font-medium uppercase tracking-wide",
                          availability === "Available" ? "text-teal-300" : "text-zinc-500",
                        )}
                      >
                        {availability}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="absolute right-4 top-4 z-10 flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>

          <div className="hide-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pb-4 pt-6">
            {!capabilitiesLoaded ? (
              <p role="status" className="text-sm text-zinc-400">Checking provider availability…</p>
            ) : capabilitiesError ? (
              <div role="alert" className="space-y-2 text-sm text-rose-300">
                <p>Provider availability could not be loaded. Registration is disabled.</p>
                <button
                  type="button"
                  onClick={() => setCapabilitiesReload((value) => value + 1)}
                  className="cursor-pointer underline"
                >
                  Retry availability check
                </button>
              </div>
            ) : !supported ? (
              <p role="status" className="text-sm text-amber-200">
                {unavailableMessage(selectedCapabilities?.registration.reasonCode)}
              </p>
            ) : (
              <p className="text-sm text-zinc-400">
                Number registration is available. Inbound calling activates after provider
                routing is verified; outbound calling and messaging remain unavailable.
              </p>
            )}
            {error ? <p role="alert" className="text-sm text-rose-300">{error}</p> : null}
            {supported && selectedCapabilities ? (
              <fieldset disabled={busy} className="space-y-5">
                <ProviderForm
                  provider={provider}
                  form={form}
                  capabilities={selectedCapabilities}
                  set={set}
                />
              </fieldset>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-3 px-6 pb-6 pt-3">
            <button
              type="button"
              onClick={onClose}
              className="h-10 cursor-pointer rounded-md border border-zinc-700 px-5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!ready}
              onClick={() => void submit()}
              className="h-10 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? "Saving…" : def.submitLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

type SetField = <K extends keyof FormState>(key: K, value: FormState[K]) => void;

function ProviderForm({
  provider,
  form,
  capabilities,
  set,
}: {
  provider: PhoneNumberProvider;
  form: FormState;
  capabilities: PhoneNumberProviderCapabilities;
  set: SetField;
}) {
  if (isCredentialFieldCarrier(provider)) {
    const def = PHONE_PROVIDERS.find((entry) => entry.id === provider)!;
    return (
      <>
        <PhoneField
          id={`${provider}-number`}
          label={`${def.shortLabel} Phone Number`}
          value={form.number}
          country={form.country}
          autoFocus
          onChange={(v) => set("number", v)}
          onCountryChange={(c) => set("country", c)}
        />
        {CARRIER_CREDENTIAL_FIELDS[provider].map((field) => (field.options ? (
          <div key={field.key}>
            <span className="mb-2 block text-sm font-medium text-white">{field.label}</span>
            <Dropdown
              value={form.carrier[field.key] ?? ""}
              options={field.options}
              onChange={(v) => set("carrier", { ...form.carrier, [field.key]: v })}
              ariaLabel={field.label}
              placeholder={field.placeholder}
              triggerClassName="h-10 border-zinc-800 bg-neutral-900 hover:border-zinc-700"
            />
            {field.hint ? <p className="mt-2 text-xs text-white/40">{field.hint}</p> : null}
          </div>
        ) : (
          <TextField
            key={field.key}
            id={`${provider}-${field.key}`}
            label={field.label}
            type={field.secret ? "password" : "text"}
            value={form.carrier[field.key] ?? ""}
            placeholder={field.placeholder}
            hint={field.hint}
            onChange={(v) => set("carrier", { ...form.carrier, [field.key]: v })}
          />
        )))}
        <TextField
          id={`${provider}-label`}
          label="Label"
          value={form.label}
          placeholder="Label for Phone Number"
          onChange={(v) => set("label", v)}
        />
      </>
    );
  }
  switch (provider) {
    case "acalys":
      return (
        <>
          <TextField
            id="phone-area-code"
            label="Area Code"
            value={form.areaCode}
            placeholder="e.g. 346, 984, 326"
            autoFocus
            onChange={(v) => set("areaCode", v)}
          />
          <InfoCard title="Free US phone numbers" tagline="Up to 5 per account">
            Only US area codes are supported. For international numbers, use the import options in
            the Phone Number Options panel.
          </InfoCard>
          <InfoCard title="Inbound only" tagline="Acalys numbers can receive calls">
            For new accounts, Acalys numbers cannot make outbound calls. To make outbound calls,
            import your own phone number using the supported providers.
          </InfoCard>
        </>
      );

    case "acalys-sip":
      return (
        <>
          <TextField
            id="sip-identifier"
            label="SIP Identifier"
            value={form.sipIdentifier}
            placeholder="my-example-identifier"
            hint={`Will be used as: sip:${form.sipIdentifier.trim() || "identifier"}@${SIP_DOMAIN}`}
            autoFocus
            onChange={(v) => set("sipIdentifier", v)}
          />
          <TextField
            id="sip-label"
            label="Label"
            value={form.label}
            placeholder="Label for SIP URI"
            onChange={(v) => set("label", v)}
          />
          <div className="space-y-4">
            <h3 className="text-sm font-medium text-white">SIP Authentication (Optional)</h3>
            <TextField
              id="sip-username"
              label="Username"
              value={form.sipUsername}
              placeholder="SIP Authentication Username"
              onChange={(v) => set("sipUsername", v)}
            />
            <TextField
              id="sip-password"
              label="Password"
              type="password"
              value={form.sipPassword}
              placeholder="SIP Authentication Password"
              onChange={(v) => set("sipPassword", v)}
            />
          </div>
          <DocsLink href={acalysDocsUrl("/phone-numbers/sip")}>
            Read more about using SIP with Acalys in the documentation
          </DocsLink>
        </>
      );

    case "twilio":
      return (
        <>
          <PhoneField
            id="twilio-number"
            label="Twilio Phone Number"
            value={form.number}
            country={form.country}
            autoFocus
            onChange={(v) => set("number", v)}
            onCountryChange={(c) => set("country", c)}
          />
          <TextField
            id="twilio-sid"
            label="Twilio Account SID"
            value={form.accountSid}
            placeholder="Twilio Account SID"
            onChange={(v) => set("accountSid", v)}
          />
          <TextField
            id="twilio-token"
            label="Twilio Auth Token"
            type="password"
            value={form.authToken}
            placeholder="Twilio Auth Token"
            onChange={(v) => set("authToken", v)}
          />
          <TextField
            id="twilio-label"
            label="Label"
            value={form.label}
            placeholder="Label for Phone Number"
            onChange={(v) => set("label", v)}
          />
          {capabilities.sms ? (
            <div className="flex items-center justify-between gap-4 rounded-lg border border-zinc-800 bg-white/[0.02] p-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-white">SMS Enabled</p>
                <p className="mt-1 text-sm text-white/50">Enable SMS messaging for this phone number</p>
              </div>
              <Toggle on={form.smsEnabled} onChange={(v) => set("smsEnabled", v)} label="SMS enabled" />
            </div>
          ) : (
            <InfoCard title="Voice only" tagline="Messaging is not certified">
              SMS is not available for this provider in the current Acalys deployment.
            </InfoCard>
          )}
        </>
      );

    case "vonage":
      return (
        <>
          <PhoneField
            id="vonage-number"
            label="Vonage Phone Number"
            value={form.number}
            country={form.country}
            autoFocus
            onChange={(v) => set("number", v)}
            onCountryChange={(c) => set("country", c)}
          />
          <TextField
            id="vonage-key"
            label="API Key"
            value={form.apiKey}
            placeholder="Enter API Key"
            onChange={(v) => set("apiKey", v)}
          />
          <TextField
            id="vonage-secret"
            label="API Secret"
            type="password"
            value={form.apiSecret}
            placeholder="Enter API Secret"
            onChange={(v) => set("apiSecret", v)}
          />
          <TextField
            id="vonage-label"
            label="Label"
            value={form.label}
            placeholder="Label for Phone Number"
            onChange={(v) => set("label", v)}
          />
        </>
      );

    case "telnyx":
      return (
        <>
          <PhoneField
            id="telnyx-number"
            label="Telnyx Phone Number"
            value={form.number}
            country={form.country}
            autoFocus
            onChange={(v) => set("number", v)}
            onCountryChange={(c) => set("country", c)}
          />
          <TextField
            id="telnyx-key"
            label="API Key"
            type="password"
            value={form.apiKey}
            placeholder="KEY..."
            hint="A Telnyx API v2 key. Acalys uses it to route this number's calls to a Call Control application it creates in your account."
            onChange={(v) => set("apiKey", v)}
          />
          <TextField
            id="telnyx-public-key"
            label="Public Key"
            value={form.publicKey}
            placeholder="Base64 public key"
            hint="From the Telnyx portal: Keys & Credentials, Public Key. It proves call events come from your account."
            onChange={(v) => set("publicKey", v)}
          />
          <TextField
            id="telnyx-label"
            label="Label"
            value={form.label}
            placeholder="Label for Phone Number"
            onChange={(v) => set("label", v)}
          />
        </>
      );

    case "byo-sip":
      return (
        <>
          <TextField
            id="byo-number"
            label="Phone Number"
            value={form.number}
            placeholder="+14155551234"
            autoFocus
            onChange={(v) => set("number", v)}
          />
          <CheckboxField
            id="byo-non-e164"
            label="Allow non-E164 phone numbers"
            description="Check this box to disable E164 format validation and use custom phone number formats"
            checked={form.allowNonE164}
            onChange={(v) => set("allowNonE164", v)}
          />
          <div>
            <span className="mb-2 block text-sm font-medium text-white">SIP Trunk Credential</span>
            <Dropdown
              value={form.trunkCredential}
              options={[]}
              onChange={(v) => set("trunkCredential", v)}
              ariaLabel="SIP Trunk Credential"
              placeholder="Select a SIP trunk credential"
              emptyText="No SIP trunk credentials found."
              triggerClassName="h-10 border-zinc-800 bg-neutral-900 hover:border-zinc-700"
            />
          </div>
          <TextField
            id="byo-label"
            label="Label"
            value={form.label}
            placeholder="Label for Phone Number"
            onChange={(v) => set("label", v)}
          />
          <DocsLink href={acalysDocsUrl("/phone-numbers/sip-trunking")}>
            Read more about SIP trunking in the documentation
          </DocsLink>
        </>
      );
  }
}
