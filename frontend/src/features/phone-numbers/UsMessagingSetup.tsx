"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import { messagingApi, type MessagingEndpoint } from "@/lib/api/messaging";
import {
  actionKey, usMessagingApi, type UsBrand, type UsBusinessProfile, type UsCampaign, type UsLifecycle, type UsRequirements,
  type UsTollFreeVerification,
} from "@/lib/api/us-messaging";
import { READINESS, RequirementList } from "./NumberMessagingCompliance";

/**
 * US messaging setup (SMS phase 3A): what a US sender needs before it can text US recipients, and
 * the actions that get it there. Everything it shows -- what is required, whether a submission is
 * allowed, whether the sender is ready -- is the backend's answer; this screen never decides.
 *
 * Brands are registered in the provider's own console (the account is the business's); here they
 * are found and followed. Campaigns and toll-free verifications are drafted here and submitted only
 * when the business presses Submit, which for a campaign means acknowledging the provider's fees.
 */

const INPUT = "w-full rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500";
const PRIMARY = "h-9 rounded-md bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40";
const SECONDARY = "h-9 rounded-md border border-zinc-700 px-4 text-sm text-white/80 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";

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

      {endpoint?.messagingCompliance.route === "10dlc" ? <TenDlc data={data} endpoint={endpoint} busy={busy} act={act} /> : null}
      {endpoint?.messagingCompliance.route === "toll_free" ? <TollFree data={data} endpoint={endpoint} busy={busy} act={act} /> : null}
    </div>
  );
}

type SectionProps = { data: Data; endpoint: MessagingEndpoint; busy: boolean; act: (action: () => Promise<unknown>) => Promise<void> };

function TenDlc({ data, endpoint, busy, act }: SectionProps) {
  const brands = data.brands.filter((brand) => brand.providerAccountId === endpoint.providerAccountId);
  const campaigns = data.campaigns.filter((campaign) => campaign.providerAccountId === endpoint.providerAccountId);
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  return (
    <>
      <Panel title="Brand">
        <p className="text-xs text-white/50">Register your brand in your provider&apos;s console; Acalys finds it in your account and follows its review.</p>
        {brands.length === 0 ? <p className="text-sm text-white/45">No brand found yet.</p> : (
          <ul role="list" aria-label="Brands" className="flex flex-col gap-1">
            {brands.map((brand) => (
              <li key={brand.id} className="flex items-center gap-2 rounded-lg border border-zinc-800 px-3 py-2 text-sm">
                <span className="text-white/80">{brand.tcrBrandId ?? brand.brandType ?? "Brand"}</span>
                <span className="ml-auto"><Status record={brand} /></span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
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
                        <button type="button" className={PRIMARY} disabled={busy || !acknowledged[campaign.id]}
                          onClick={() => void act(() => usMessagingApi.submitCampaign(campaign.id, true, actionKey()))}>Submit campaign</button>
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

function TollFree({ data, endpoint, busy, act }: SectionProps) {
  const existing = data.tollFree.find((verification) => verification.endpointId === endpoint.id) ?? null;
  const profiles = data.profiles.filter((profile) => profile.providerAccountId === endpoint.providerAccountId);
  const enums = data.requirements.enumerations;
  const [form, setForm] = useState({
    businessProfileId: "", businessName: existing?.businessName ?? "", businessWebsite: existing?.businessWebsite ?? "",
    notificationEmail: existing?.notificationEmail ?? "", businessType: existing?.businessType ?? "", businessRegistrationNumber: "",
    businessRegistrationAuthority: existing?.businessRegistrationAuthority ?? "", businessRegistrationCountry: existing?.businessRegistrationCountry ?? "US",
    useCaseCategories: existing?.useCaseCategories ?? [], useCaseSummary: existing?.useCaseSummary ?? "",
    productionMessageSample: existing?.productionMessageSample ?? "", optInType: existing?.optInType ?? "",
    optInImageUrl: existing?.optInImageUrls[0] ?? "", messageVolume: existing?.messageVolume ?? "",
    privacyPolicyUrl: existing?.privacyPolicyUrl ?? "", termsAndConditionsUrl: existing?.termsAndConditionsUrl ?? "",
  });
  const editable = !existing || existing.status === "draft" || (existing.status === "rejected" && existing.editAllowed === true);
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
  const body = () => {
    const values = {
      businessName: form.businessName || null, businessWebsite: form.businessWebsite || null, notificationEmail: form.notificationEmail || null,
      businessType: form.businessType || null, businessRegistrationAuthority: form.businessRegistrationAuthority || null,
      businessRegistrationCountry: form.businessRegistrationCountry || null, useCaseCategories: form.useCaseCategories,
      useCaseSummary: form.useCaseSummary || null, productionMessageSample: form.productionMessageSample || null, optInType: form.optInType || null,
      optInImageUrls: form.optInImageUrl ? [form.optInImageUrl] : [], messageVolume: form.messageVolume || null,
      privacyPolicyUrl: form.privacyPolicyUrl || null, termsAndConditionsUrl: form.termsAndConditionsUrl || null,
      ...(form.businessProfileId ? { businessProfileId: form.businessProfileId } : {}),
      // Only sent when typed: the stored number is never sent back to the browser.
      ...(form.businessRegistrationNumber ? { businessRegistrationNumber: form.businessRegistrationNumber } : {}),
    };
    return values;
  };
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
      {existing?.lastOperation?.state === "outcome_unknown" ? (
        <p className="text-xs text-amber-300">The provider did not confirm the submission. Acalys is checking and will not submit it again.</p>
      ) : null}
      <select aria-label="Business profile" className={INPUT} disabled={!editable} value={form.businessProfileId} onChange={(event) => setForm({ ...form, businessProfileId: event.target.value })}>
        <option value="">{profiles.length > 0 ? "Business profile" : "No business profile found: create one in your provider's console"}</option>
        {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.friendlyName ?? profile.customerProfileSid} — {lifecycleLabel(profile)}</option>)}
      </select>
      {text("businessName", "Business name")}
      {text("businessWebsite", "Business website", "https://…")}
      {text("notificationEmail", "Notification email")}
      {select("businessType", "Business type", enums.businessType)}
      {text("businessRegistrationNumber", "Business registration number", existing?.businessRegistrationNumberMasked ? `Saved: ${existing.businessRegistrationNumberMasked}` : "Business registration number (EIN)")}
      {select("businessRegistrationAuthority", "Registration authority", enums.businessRegistrationAuthority)}
      <fieldset className="flex flex-wrap gap-3" disabled={!editable} aria-label="Use case categories">
        {enums.useCaseCategories.map((category) => (
          <label key={category} className="flex items-center gap-1 text-xs text-white/70">
            <input type="checkbox" checked={form.useCaseCategories.includes(category)} onChange={(event) => setForm({
              ...form, useCaseCategories: event.target.checked ? [...form.useCaseCategories, category] : form.useCaseCategories.filter((value) => value !== category),
            })} />
            {category.replaceAll("_", " ").toLowerCase()}
          </label>
        ))}
      </fieldset>
      {text("useCaseSummary", "Use case summary")}
      {text("productionMessageSample", "Sample message")}
      {select("optInType", "How people opt in", enums.optInType)}
      {text("optInImageUrl", "Opt-in screenshot URL", "https://… image of your opt-in")}
      {text("messageVolume", "Monthly messages", "e.g. 1,000")}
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
              {existing.status === "rejected" ? "Resubmit verification" : "Submit verification"}
            </button>
          ) : null}
        </div>
      ) : existing ? (
        <div><button type="button" className={SECONDARY} disabled={busy} onClick={() => void act(() => usMessagingApi.reconcile(existing.registrationId))}>Refresh</button></div>
      ) : null}
    </Panel>
  );
}
