"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import { messagingApi, type MessagingEndpoint } from "@/lib/api/messaging";
import {
  actionKey, usMessagingApi, type UsBrand, type UsBusinessProfile, type UsCampaign, type UsLifecycle, type UsProviderCapabilities,
  type UsProviderRequirements, type UsRequirements, type UsTollFreeVerification,
} from "@/lib/api/us-messaging";
import { READINESS, RequirementList } from "./NumberMessagingCompliance";

/**
 * US messaging setup (SMS phase 3A; any provider since 3B): what a US sender needs before it can
 * text US recipients, and the actions that get it there. Everything it shows -- what is required,
 * whether a submission is allowed, whether the sender is ready, what the sender's provider can do
 * and asks for -- is the backend's answer; this screen never decides, and never by a provider's
 * name: it reads the provider's declared capabilities and requirements.
 *
 * Where the provider takes brands by API, a brand is drafted and registered here (and a sole
 * proprietor verified by the PIN the provider texts); elsewhere brands are registered in the
 * provider's console and found here. Campaigns and toll-free verifications are drafted here and
 * submitted only when the business presses Submit, acknowledging the provider's fees (and its
 * campaign terms, where it asks).
 */

const INPUT = "w-full rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500";
const PRIMARY = "h-9 rounded-md bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40";
const SECONDARY = "h-9 rounded-md border border-zinc-700 px-4 text-sm text-white/80 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";
const ENTITY_TYPES = ["PRIVATE_PROFIT", "PUBLIC_PROFIT", "NON_PROFIT", "GOVERNMENT", "SOLE_PROPRIETOR"] as const;
const ROUTE_STATUS: Record<string, string> = {
  unverified: "Not checked yet",
  pending: "Being set up",
  confirmed: "Confirmed",
  failed: "Could not be confirmed",
  removed: "Removed",
};

/** A registration's state in plain words. An approval only the customer reported is not shown as one. */
export function lifecycleLabel(record: Pick<UsLifecycle, "status" | "verified">): string {
  switch (record.status) {
    case "draft": return "Draft";
    case "action_required": return "Action required";
    case "submitted": return "Submitted";
    case "pending": return "Under review";
    case "approved": return record.verified ? "Registration approved" : "Approval not verified";
    case "rejected": return "Rejected";
    case "suspended": return "Suspended";
    case "expired": return "Expired";
    case "cancelled": return "Cancelled";
  }
}

/** The server's field problems (`details.problems`), as one line each. */
function problemsOf(error: unknown): string[] {
  if (!(error instanceof AcalysApiError)) return [];
  const problems = (error.details as { problems?: Array<{ field: string; code: string }> } | undefined)?.problems;
  return problems?.map((problem) => `${problem.field}: ${problem.code.replaceAll("_", " ")}`) ?? [];
}

function Status({ record }: { record: UsLifecycle }) {
  const tone = record.usable ? "text-teal-300" : record.status === "rejected" || record.status === "suspended" ? "text-rose-300" : "text-amber-300";
  return <span className={cn("text-xs", tone)}>{lifecycleLabel(record)}</span>;
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-white/[0.02] p-5">
      <h2 className="text-base font-medium text-white">{title}</h2>
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

type Data = {
  requirements: UsRequirements;
  endpoints: MessagingEndpoint[];
  profiles: UsBusinessProfile[];
  brands: UsBrand[];
  campaigns: UsCampaign[];
  tollFree: UsTollFreeVerification[];
};

export function UsMessagingSetup() {
  const search = useSearchParams();
  const [data, setData] = useState<Data | null>(null);
  const [selected, setSelected] = useState<string | null>(search.get("endpoint"));
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    const [requirements, endpoints, profiles, brands, campaigns, tollFree] = await Promise.all([
      usMessagingApi.requirements(signal), messagingApi.endpoints(signal), usMessagingApi.businessProfiles(signal),
      usMessagingApi.brands(signal), usMessagingApi.campaigns(signal), usMessagingApi.tollFree(signal),
    ]);
    if (signal?.aborted) return;
    setData({ requirements, endpoints: endpoints.items, profiles: profiles.items, brands: brands.items, campaigns: campaigns.items, tollFree: tollFree.items });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((cause: unknown) => { if (!controller.signal.aborted) setError(messageOf(cause)); });
    return () => controller.abort();
  }, [load]);

  const usEndpoints = useMemo(() => (data?.endpoints ?? []).filter((endpoint) => endpoint.active && endpoint.messagingCompliance.jurisdiction === "US"), [data]);
  const endpoint = usEndpoints.find((candidate) => candidate.id === selected) ?? usEndpoints[0] ?? null;

  /** Run one action, then re-read everything: the backend's state is the only state. */
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null); setProblems([]);
    try {
      await action();
      await load();
    } catch (cause) {
      setError(messageOf(cause));
      setProblems(problemsOf(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="p-8">{error ? <p role="alert" className="text-sm text-rose-300">{error}</p> : <p className="text-sm text-white/45">Loading…</p>}</div>;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 p-8">
      <header>
        <h1 className="text-xl font-medium text-white">US messaging setup</h1>
        <p className="mt-1 text-sm text-white/50">
          Texts from a US number to US recipients need a registered sender: a 10-digit number an approved A2P campaign covers,
          or a toll-free number with an approved verification. Policy {data.requirements.policy.version}.
        </p>
      </header>

      {error ? (
        <div role="alert" className="rounded-lg border border-rose-900 bg-rose-950/30 p-3 text-sm text-rose-200">
          <p>{error}</p>
          {problems.length > 0 ? <ul className="mt-2 list-disc pl-5 text-xs">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul> : null}
        </div>
      ) : null}

      {usEndpoints.length === 0 ? <p className="text-sm text-white/45">No US number has SMS on yet.</p> : (
        <Panel title="Number">
          <select aria-label="Number" className={INPUT} value={endpoint?.id ?? ""} onChange={(event) => setSelected(event.target.value)}>
            {usEndpoints.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.address}</option>)}
          </select>
          {endpoint ? (
            <>
              <p className="text-sm text-white/80">{(READINESS[endpoint.messagingCompliance.status] ?? READINESS.blocked).label}</p>
              {endpoint.messagingCompliance.grace ? (
                <p className="text-xs text-amber-300">
                  This number sent texts before registration was required, so it keeps sending
                  {data.requirements.existingSenderGraceUntil ? ` until ${new Date(data.requirements.existingSenderGraceUntil).toLocaleDateString()}` : " for now"} —
                  register it to keep sending after that.
                </p>
              ) : null}
              {endpoint.inboundRoute && endpoint.inboundRoute.status !== "confirmed" ? (
                <div className="rounded-lg border border-amber-900/60 bg-amber-950/20 p-3 text-xs text-amber-200">
                  <p>
                    Replies to this number (including STOP) must reach Acalys before it can text anyone. Acalys puts the number on its
                    messaging profile in your provider account and confirms it: {ROUTE_STATUS[endpoint.inboundRoute.status] ?? endpoint.inboundRoute.status}.
                  </p>
                  <button type="button" className={cn(SECONDARY, "mt-2")} disabled={busy}
                    onClick={() => void act(() => messagingApi.reconcileInboundRoute(endpoint.id))}>Check messaging route</button>
                </div>
              ) : null}
              <RequirementList requirements={endpoint.messagingCompliance.requirements} />
              <div>
                <button type="button" className={SECONDARY} disabled={busy || !endpoint.providerAccountId}
                  onClick={() => void act(() => usMessagingApi.sync(endpoint.providerAccountId!))}>
                  Find registrations in my provider account
                </button>
                {!endpoint.providerAccountId ? <p className="mt-1 text-xs text-white/45">Move this number onto a provider account to register it.</p> : null}
              </div>
            </>
          ) : null}
        </Panel>
      )}

      {endpoint && !integrationOf(data.requirements, endpoint) ? (
        <p className="text-sm text-white/45">Acalys cannot manage messaging registrations with this number&apos;s provider yet.</p>
      ) : null}
      {endpoint && integrationOf(data.requirements, endpoint) && endpoint.messagingCompliance.route === "10dlc" ? (
        <TenDlc data={data} endpoint={endpoint} integration={integrationOf(data.requirements, endpoint)!} busy={busy} act={act} />
      ) : null}
      {endpoint && integrationOf(data.requirements, endpoint) && endpoint.messagingCompliance.route === "toll_free" ? (
        <TollFree key={endpoint.id} data={data} endpoint={endpoint} integration={integrationOf(data.requirements, endpoint)!} busy={busy} act={act} />
      ) : null}
    </div>
  );
}

/** What the sender's provider can do and asks for, as the backend publishes it -- looked up, never branched on. */
type Integration = { capabilities: UsProviderCapabilities; requirements: UsProviderRequirements };

function integrationOf(requirements: UsRequirements, endpoint: MessagingEndpoint): Integration | null {
  const capabilities = requirements.providerCapabilities?.[endpoint.provider];
  const provider = requirements.providerRequirements?.[endpoint.provider];
  return capabilities && provider ? { capabilities, requirements: provider } : null;
}

type SectionProps = {
  data: Data; endpoint: MessagingEndpoint; integration: Integration; busy: boolean; act: (action: () => Promise<unknown>) => Promise<void>;
};

function TenDlc({ data, endpoint, integration, busy, act }: SectionProps) {
  const brands = data.brands.filter((brand) => brand.providerAccountId === endpoint.providerAccountId);
  const campaigns = data.campaigns.filter((campaign) => campaign.providerAccountId === endpoint.providerAccountId);
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  const [terms, setTerms] = useState<Record<string, boolean>>({});
  const askTerms = integration.capabilities.campaignTermsAcknowledgement;
  return (
    <>
      <Panel title="Brand">
        {integration.capabilities.brandRegistration === "api" ? (
          <p className="text-xs text-white/50">Register your brand here; your provider submits it for review and Acalys follows it.</p>
        ) : (
          <p className="text-xs text-white/50">Register your brand in your provider&apos;s console; Acalys finds it in your account and follows its review.</p>
        )}
        {brands.length === 0 ? <p className="text-sm text-white/45">No brand found yet.</p> : (
          <ul role="list" aria-label="Brands" className="flex flex-col gap-1">
            {brands.map((brand) => <BrandRow key={brand.id} brand={brand} integration={integration} busy={busy} act={act} />)}
          </ul>
        )}
      </Panel>
      {integration.capabilities.brandRegistration === "api" && endpoint.providerAccountId && integration.requirements.brand ? (
        <BrandDraftForm providerAccountId={endpoint.providerAccountId} busy={busy} act={act} />
      ) : null}
      <Panel title="Campaigns">
        {campaigns.length === 0 ? <p className="text-sm text-white/45">No campaign yet.</p> : (
          <ul role="list" aria-label="Campaigns" className="flex flex-col gap-2">
            {campaigns.map((campaign) => {
              const attached = campaign.senders.find((sender) => sender.endpointId === endpoint.id);
              const attachable = ["submitted", "pending", "approved"].includes(campaign.status) && attached?.assignmentStatus !== "confirmed";
              return (
                <li key={campaign.id} className="rounded-lg border border-zinc-800 px-3 py-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="text-white/80">{campaign.useCase}</span>
                    <span className="ml-auto"><Status record={campaign} /></span>
                  </div>
                  {attached ? <p className="mt-1 text-xs text-white/50">This number: {attached.assignmentStatus.replaceAll("_", " ")}</p> : null}
                  {campaign.lastOperation?.state === "outcome_unknown" ? (
                    <p className="mt-1 text-xs text-amber-300">The provider did not confirm the last action. Acalys is checking and will not repeat it.</p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    {campaign.status === "draft" ? (
                      <>
                        <label className="flex items-center gap-2 text-xs text-white/70">
                          <input type="checkbox" checked={!!acknowledged[campaign.id]} onChange={(event) => setAcknowledged({ ...acknowledged, [campaign.id]: event.target.checked })} />
                          I understand submitting a campaign incurs the provider&apos;s registration fees.
                        </label>
                        {askTerms ? (
                          <label className="flex items-center gap-2 text-xs text-white/70">
                            <input type="checkbox" checked={!!terms[campaign.id]} onChange={(event) => setTerms({ ...terms, [campaign.id]: event.target.checked })} />
                            I accept the provider&apos;s terms for this campaign.
                          </label>
                        ) : null}
                        <button type="button" className={PRIMARY} disabled={busy || !acknowledged[campaign.id] || (askTerms && !terms[campaign.id])}
                          onClick={() => void act(() => (askTerms
                            ? usMessagingApi.submitCampaign(campaign.id, true, actionKey(), true)
                            : usMessagingApi.submitCampaign(campaign.id, true, actionKey())))}>Submit campaign</button>
                      </>
                    ) : null}
                    {attachable ? (
                      <button type="button" className={SECONDARY} disabled={busy}
                        onClick={() => void act(() => usMessagingApi.attachSender(campaign.id, endpoint.id, actionKey()))}>Attach this number</button>
                    ) : null}
                    {campaign.status !== "draft" ? (
                      <button type="button" className={SECONDARY} disabled={busy} onClick={() => void act(() => usMessagingApi.reconcile(campaign.registrationId))}>Refresh</button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
      <CampaignDraftForm brands={brands.filter((brand) => brand.usable)} busy={busy} act={act} />
    </>
  );
}

/** One brand: its review, and -- for one drafted here -- its submission and a sole proprietor's PIN. */
function BrandRow({ brand, integration, busy, act }: { brand: UsBrand; integration: Integration; busy: boolean; act: SectionProps["act"] }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [pin, setPin] = useState("");
  const verifiesByPin = integration.capabilities.soleProprietorVerification === "otp" && brand.otp !== null
    && brand.brandRegistrationSid !== null && brand.status !== "approved";
  return (
    <li className="rounded-lg border border-zinc-800 px-3 py-2 text-sm">
      <div className="flex items-center gap-2">
        <span className="text-white/80">{brand.draft?.displayName ?? brand.tcrBrandId ?? brand.brandType ?? "Brand"}</span>
        <span className="ml-auto"><Status record={brand} /></span>
      </div>
      {brand.lastOperation?.state === "outcome_unknown" ? (
        <p className="mt-1 text-xs text-amber-300">The provider did not confirm the last action. Acalys is checking and will not repeat it.</p>
      ) : null}
      {brand.origin === "acalys" && brand.status === "draft" ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-white/70">
            <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
            I understand registering a brand incurs the provider&apos;s brand fee.
          </label>
          <button type="button" className={PRIMARY} disabled={busy || !acknowledged}
            onClick={() => void act(() => usMessagingApi.submitBrand(brand.id, true, actionKey()))}>Register brand</button>
        </div>
      ) : null}
      {verifiesByPin ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p className="w-full text-xs text-white/50">
            Your provider verifies a sole proprietor by a PIN texted to {brand.draft?.mobilePhoneMasked ?? "the owner's mobile"}.
          </p>
          <button type="button" className={SECONDARY} disabled={busy}
            onClick={() => void act(() => usMessagingApi.requestBrandOtp(brand.id, actionKey()))}>{brand.otp?.requestedAt ? "Send a new PIN" : "Send PIN"}</button>
          {brand.otp?.requestedAt ? (
            <>
              <input aria-label="Verification PIN" className={cn(INPUT, "w-32")} inputMode="numeric" autoComplete="one-time-code" value={pin}
                onChange={(event) => setPin(event.target.value.trim())} />
              <button type="button" className={PRIMARY} disabled={busy || !/^[0-9A-Za-z]{4,10}$/.test(pin)}
                onClick={() => void act(async () => { await usMessagingApi.verifyBrandOtp(brand.id, pin, actionKey()); setPin(""); })}>Verify</button>
            </>
          ) : null}
        </div>
      ) : null}
      {brand.status !== "draft" ? (
        <div className="mt-2"><button type="button" className={SECONDARY} disabled={busy} onClick={() => void act(() => usMessagingApi.reconcile(brand.registrationId))}>Refresh</button></div>
      ) : null}
    </li>
  );
}

/** A brand drafted here: nothing reaches the provider until "Register brand". */
function BrandDraftForm({ providerAccountId, busy, act }: { providerAccountId: string; busy: boolean; act: SectionProps["act"] }) {
  const [form, setForm] = useState({
    entityType: "PRIVATE_PROFIT", displayName: "", companyName: "", ein: "", firstName: "", lastName: "", mobilePhone: "", phone: "", email: "",
    website: "", vertical: "", street: "", city: "", state: "", postalCode: "", country: "US",
  });
  const sole = form.entityType === "SOLE_PROPRIETOR";
  const text = (name: keyof typeof form, label: string, placeholder = label) => (
    <input aria-label={label} placeholder={placeholder} className={INPUT} value={form[name]} onChange={(event) => setForm({ ...form, [name]: event.target.value })} />
  );
  const value = (field: string) => (field.trim() === "" ? null : field.trim());
  return (
    <Panel title="New brand">
      <select aria-label="Business type" className={INPUT} value={form.entityType} onChange={(event) => setForm({ ...form, entityType: event.target.value })}>
        {ENTITY_TYPES.map((type) => <option key={type} value={type}>{type.replaceAll("_", " ").toLowerCase()}</option>)}
      </select>
      {text("displayName", "Brand name")}
      {sole ? (
        <>
          {text("firstName", "Owner first name")}
          {text("lastName", "Owner last name")}
          {text("mobilePhone", "Owner mobile", "Owner mobile (+1…): the verification PIN is texted here")}
        </>
      ) : (
        <>
          {text("companyName", "Legal company name")}
          {text("ein", "Tax ID (EIN)")}
          {text("website", "Website", "https://…")}
        </>
      )}
      {text("phone", "Business phone", "Business phone (+1…)")}
      {text("email", "Contact email")}
      {text("vertical", "Industry", "Industry (e.g. HEALTHCARE)")}
      {text("street", "Street address")}
      {text("city", "City")}
      {text("state", "State", "State (2 letters)")}
      {text("postalCode", "ZIP code")}
      <div>
        <button type="button" className={SECONDARY} disabled={busy || form.displayName.trim() === ""}
          onClick={() => void act(() => usMessagingApi.createBrand({
            providerAccountId, entityType: form.entityType, displayName: form.displayName.trim(), country: "US",
            companyName: sole ? null : value(form.companyName), ein: sole ? null : value(form.ein), website: sole ? null : value(form.website),
            firstName: sole ? value(form.firstName) : null, lastName: sole ? value(form.lastName) : null, mobilePhone: sole ? value(form.mobilePhone) : null,
            phone: value(form.phone), email: value(form.email), vertical: value(form.vertical.toUpperCase()), street: value(form.street),
            city: value(form.city), state: value(form.state.toUpperCase()), postalCode: value(form.postalCode),
          }))}>Save brand draft</button>
      </div>
    </Panel>
  );
}

function CampaignDraftForm({ brands, busy, act }: { brands: UsBrand[]; busy: boolean; act: SectionProps["act"] }) {
  const [brandId, setBrandId] = useState("");
  const [useCases, setUseCases] = useState<string[]>([]);
  const [form, setForm] = useState({ useCase: "", description: "", messageFlow: "", sample1: "", sample2: "", links: false, phone: false, privacy: "", terms: "" });
  useEffect(() => {
    if (!brandId) return;
    usMessagingApi.useCases(brandId).then((answer) => setUseCases(answer.useCases)).catch(() => setUseCases([]));
  }, [brandId]);
  if (brands.length === 0) return null;
  const field = (name: keyof typeof form) => ({ value: String(form[name]), onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setForm({ ...form, [name]: event.target.value }) });
  return (
    <Panel title="New campaign">
      <select aria-label="Brand" className={INPUT} value={brandId} onChange={(event) => setBrandId(event.target.value)}>
        <option value="">Choose an approved brand</option>
        {brands.map((brand) => <option key={brand.id} value={brand.id}>{brand.tcrBrandId ?? brand.id}</option>)}
      </select>
      <select aria-label="Use case" className={INPUT} {...field("useCase")} disabled={useCases.length === 0}>
        <option value="">Use case</option>
        {useCases.map((code) => <option key={code} value={code}>{code}</option>)}
      </select>
      <textarea aria-label="Description" className={INPUT} placeholder="What these texts are for (40+ characters)" {...field("description")} />
      <textarea aria-label="How people opt in" className={INPUT} placeholder="How people agree to receive these texts (40+ characters)" {...field("messageFlow")} />
      <input aria-label="Sample message 1" className={INPUT} placeholder="Sample message" {...field("sample1")} />
      <input aria-label="Sample message 2" className={INPUT} placeholder="Another sample message" {...field("sample2")} />
      <label className="flex items-center gap-2 text-xs text-white/70"><input type="checkbox" checked={form.links} onChange={(event) => setForm({ ...form, links: event.target.checked })} />Messages contain links</label>
      <label className="flex items-center gap-2 text-xs text-white/70"><input type="checkbox" checked={form.phone} onChange={(event) => setForm({ ...form, phone: event.target.checked })} />Messages contain phone numbers</label>
      <input aria-label="Privacy policy URL" className={INPUT} placeholder="https://… privacy policy" {...field("privacy")} />
      <input aria-label="Terms and conditions URL" className={INPUT} placeholder="https://… terms and conditions" {...field("terms")} />
      <div>
        <button type="button" className={SECONDARY} disabled={busy || !brandId || !form.useCase}
          onClick={() => void act(() => usMessagingApi.createCampaign({
            brandId, useCase: form.useCase, description: form.description || null, messageFlow: form.messageFlow || null,
            messageSamples: [form.sample1, form.sample2].filter(Boolean), hasEmbeddedLinks: form.links, hasEmbeddedPhone: form.phone,
            privacyPolicyUrl: form.privacy || null, termsAndConditionsUrl: form.terms || null,
          }))}>Save draft</button>
      </div>
    </Panel>
  );
}

function TollFree({ data, endpoint, integration, busy, act }: SectionProps) {
  const existing = data.tollFree.find((verification) => verification.endpointId === endpoint.id) ?? null;
  const profiles = data.profiles.filter((profile) => profile.providerAccountId === endpoint.providerAccountId);
  const rules = integration.requirements.tollFree;
  const byProfile = integration.capabilities.tollFreeBusinessIdentity === "business_profile";
  const [form, setForm] = useState({
    businessProfileId: "", businessName: existing?.businessName ?? "", businessWebsite: existing?.businessWebsite ?? "",
    notificationEmail: existing?.notificationEmail ?? "", businessType: existing?.businessType ?? "", businessRegistrationNumber: "",
    businessRegistrationAuthority: existing?.businessRegistrationAuthority ?? "", businessRegistrationCountry: existing?.businessRegistrationCountry ?? "US",
    useCaseCategories: existing?.useCaseCategories ?? [], useCaseSummary: existing?.useCaseSummary ?? "",
    productionMessageSample: existing?.productionMessageSample ?? "", optInType: existing?.optInType ?? "", optInWorkflow: existing?.optInWorkflow ?? "",
    optInImageUrl: existing?.optInImageUrls[0] ?? "", messageVolume: existing?.messageVolume ?? "", additionalInformation: existing?.additionalInformation ?? "",
    privacyPolicyUrl: existing?.privacyPolicyUrl ?? "", termsAndConditionsUrl: existing?.termsAndConditionsUrl ?? "",
    contactFirstName: existing?.contact?.contactFirstName ?? "", contactLastName: existing?.contact?.contactLastName ?? "",
    contactEmail: existing?.contact?.contactEmail ?? "", contactPhone: "", addressLine1: "", city: existing?.contact?.city ?? "",
    state: existing?.contact?.state ?? "", postalCode: "",
  });
  // A draft, or one the provider sent back for correction (rejected or waiting on the business) and allows to be corrected.
  const editable = !existing || existing.status === "draft"
    || ((existing.status === "rejected" || existing.status === "action_required") && existing.editAllowed === true);
  const text = (name: keyof typeof form, label: string, placeholder = "") => (
    <input aria-label={label} placeholder={placeholder || label} className={INPUT} disabled={!editable}
      value={String(form[name])} onChange={(event) => setForm({ ...form, [name]: event.target.value })} />
  );
  const select = (name: keyof typeof form, label: string, options: readonly string[]) => (
    <select aria-label={label} className={INPUT} disabled={!editable} value={String(form[name])} onChange={(event) => setForm({ ...form, [name]: event.target.value })}>
      <option value="">{label}</option>
      {options.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>
  );
  const blank = (value: string) => (value.trim() === "" ? null : value.trim());
  const body = () => {
    // Typed values only: what is stored encrypted is never sent back to the browser, so an empty
    // field leaves it as it was.
    const contact = Object.fromEntries(Object.entries({
      contactFirstName: form.contactFirstName, contactLastName: form.contactLastName, contactEmail: form.contactEmail, contactPhone: form.contactPhone,
      addressLine1: form.addressLine1, city: form.city, state: form.state, postalCode: form.postalCode,
    }).filter(([, value]) => value.trim() !== "").map(([key, value]) => [key, value.trim()]));
    return {
      businessName: blank(form.businessName), businessWebsite: blank(form.businessWebsite), businessType: blank(form.businessType),
      businessRegistrationAuthority: blank(form.businessRegistrationAuthority), businessRegistrationCountry: blank(form.businessRegistrationCountry),
      useCaseCategories: form.useCaseCategories, useCaseSummary: blank(form.useCaseSummary), productionMessageSample: blank(form.productionMessageSample),
      optInImageUrls: form.optInImageUrl ? [form.optInImageUrl] : [], messageVolume: blank(form.messageVolume),
      privacyPolicyUrl: blank(form.privacyPolicyUrl), termsAndConditionsUrl: blank(form.termsAndConditionsUrl),
      ...(rules.optIn.kind === "type" ? { optInType: blank(form.optInType) } : { optInWorkflow: blank(form.optInWorkflow) }),
      ...(rules.notificationEmailRequired ? { notificationEmail: blank(form.notificationEmail) } : {}),
      ...(form.additionalInformation.trim() !== "" ? { additionalInformation: form.additionalInformation.trim() } : {}),
      ...(byProfile && form.businessProfileId ? { businessProfileId: form.businessProfileId } : {}),
      ...(!byProfile && Object.keys(contact).length > 0 ? { contact } : {}),
      ...(form.businessRegistrationNumber ? { businessRegistrationNumber: form.businessRegistrationNumber } : {}),
    };
  };
  const categories = rules.useCaseCategories;
  return (
    <Panel title="Toll-free verification">
      {existing ? (
        <div className="flex items-center gap-2 text-sm">
          <span className="text-white/80">{existing.tollfreeNumber}</span>
          <span className="ml-auto"><Status record={existing} /></span>
        </div>
      ) : <p className="text-xs text-white/50">This toll-free number needs a verification before it can text US or Canadian recipients.</p>}
      {existing?.status === "rejected" ? (
        <p className="text-xs text-rose-300">
          Rejected{existing.providerErrorCodes.length > 0 ? ` (provider codes ${existing.providerErrorCodes.join(", ")})` : ""}.
          {existing.editAllowed ? " You can correct it and resubmit." : " It cannot be corrected; start a new one."}
        </p>
      ) : null}
      {existing?.status === "action_required" ? <p className="text-xs text-amber-300">Your provider is waiting on you for this verification.</p> : null}
      {existing?.lastOperation?.state === "outcome_unknown" ? (
        <p className="text-xs text-amber-300">The provider did not confirm the submission. Acalys is checking and will not submit it again.</p>
      ) : null}
      {byProfile ? (
        <select aria-label="Business profile" className={INPUT} disabled={!editable} value={form.businessProfileId} onChange={(event) => setForm({ ...form, businessProfileId: event.target.value })}>
          <option value="">{profiles.length > 0 ? "Business profile" : "No business profile found: create one in your provider's console"}</option>
          {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.friendlyName ?? profile.customerProfileSid} — {lifecycleLabel(profile)}</option>)}
        </select>
      ) : null}
      {text("businessName", "Business name")}
      {text("businessWebsite", "Business website", "https://…")}
      {rules.notificationEmailRequired ? text("notificationEmail", "Notification email") : null}
      {select("businessType", "Business type", ENTITY_TYPES)}
      {text("businessRegistrationNumber", "Business registration number", existing?.businessRegistrationNumberMasked ? `Saved: ${existing.businessRegistrationNumberMasked}` : "Business registration number (EIN)")}
      {rules.businessRegistrationAuthority ? select("businessRegistrationAuthority", "Registration authority", rules.businessRegistrationAuthority)
        : text("businessRegistrationAuthority", "Registration type", "Registration type (e.g. EIN)")}
      {!byProfile ? (
        <fieldset className="flex flex-col gap-2" disabled={!editable} aria-label="Business contact">
          {text("contactFirstName", "Contact first name")}
          {text("contactLastName", "Contact last name")}
          {text("contactEmail", "Contact email")}
          {text("contactPhone", "Contact phone", existing?.contact?.contactPhoneMasked ? `Saved: ${existing.contact.contactPhoneMasked}` : "Contact phone (+1…)")}
          {text("addressLine1", "Business address", existing?.contact?.addressProvided ? "Saved; type to replace" : "Business address")}
          {text("city", "City")}
          {text("state", "State", "State (full name)")}
          {text("postalCode", "ZIP code", existing?.contact?.postalCodeProvided ? "Saved; type to replace" : "ZIP code")}
        </fieldset>
      ) : null}
      {categories.max === 1 ? (
        <select aria-label="Use case" className={INPUT} disabled={!editable} value={form.useCaseCategories[0] ?? ""}
          onChange={(event) => setForm({ ...form, useCaseCategories: event.target.value ? [event.target.value] : [] })}>
          <option value="">Use case</option>
          {categories.values.map((category) => <option key={category} value={category}>{category}</option>)}
        </select>
      ) : (
        <fieldset className="flex flex-wrap gap-3" disabled={!editable} aria-label="Use case categories">
          {categories.values.map((category) => (
            <label key={category} className="flex items-center gap-1 text-xs text-white/70">
              <input type="checkbox" checked={form.useCaseCategories.includes(category)} onChange={(event) => setForm({
                ...form, useCaseCategories: event.target.checked ? [...form.useCaseCategories, category] : form.useCaseCategories.filter((value) => value !== category),
              })} />
              {category.replaceAll("_", " ").toLowerCase()}
            </label>
          ))}
        </fieldset>
      )}
      {text("useCaseSummary", "Use case summary")}
      {text("productionMessageSample", "Sample message")}
      {rules.optIn.kind === "type" ? select("optInType", "How people opt in", rules.optIn.values) : (
        <textarea aria-label="How people opt in" placeholder="How people agree to receive these texts" className={INPUT} disabled={!editable}
          maxLength={rules.optIn.maxLength} value={form.optInWorkflow} onChange={(event) => setForm({ ...form, optInWorkflow: event.target.value })} />
      )}
      {text("optInImageUrl", "Opt-in screenshot URL", "https://… image of your opt-in")}
      {rules.messageVolume ? select("messageVolume", "Monthly messages", rules.messageVolume) : text("messageVolume", "Monthly messages", "e.g. 1,000")}
      {rules.additionalInformationRequired ? text("additionalInformation", "Additional information") : null}
      {text("privacyPolicyUrl", "Privacy policy URL", "https://… privacy policy")}
      {text("termsAndConditionsUrl", "Terms and conditions URL", "https://… terms and conditions")}
      {editable ? (
        <div className="flex gap-2">
          <button type="button" className={SECONDARY} disabled={busy}
            onClick={() => void act(() => (existing ? usMessagingApi.updateTollFree(existing.id, body()) : usMessagingApi.createTollFree({ endpointId: endpoint.id, ...body() })))}>
            Save draft
          </button>
          {existing ? (
            <button type="button" className={PRIMARY} disabled={busy} onClick={() => void act(() => usMessagingApi.submitTollFree(existing.id, actionKey()))}>
              {existing.status === "draft" ? "Submit verification" : "Resubmit verification"}
            </button>
          ) : null}
        </div>
      ) : existing ? (
        <div><button type="button" className={SECONDARY} disabled={busy} onClick={() => void act(() => usMessagingApi.reconcile(existing.registrationId))}>Refresh</button></div>
      ) : null}
    </Panel>
  );
}
