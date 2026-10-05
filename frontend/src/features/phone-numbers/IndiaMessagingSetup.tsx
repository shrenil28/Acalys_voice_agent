"use client";

import { useCallback, useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import {
  indiaMessagingApi, type IndiaChain, type IndiaContentTemplate, type IndiaHeader, type IndiaHeaderCategory, type IndiaPrincipalEntity,
  type IndiaReadiness, type IndiaRequirements, type IndiaRoute, type IndiaSegment, type IndiaStructureCheck, type IndiaTemplateCategory,
  type IndiaTemplatePreview, type IndiaVariable, type IndiaVariableTag,
} from "@/lib/api/india-messaging";
import type { MessagingRegistration } from "@/lib/api/messaging";
import { providerAccountsApi } from "@/lib/api/telephony-provider-accounts";
import type { TelephonyProviderAccount } from "@/types/telephony-provider-account";
import { RequirementList } from "./NumberMessagingCompliance";

/**
 * India messaging setup (SMS phase 4A): the business's DLT records -- Principal Entity, Headers,
 * structured Content Templates, Telemarketer chain, route -- and what each Header still needs.
 *
 * Everything shown is the backend's answer. A template is built as structure (fixed text and
 * pre-tagged variable slots), never as free text to be matched; the backend says whether it can be
 * registered. No DLT id is made up here, and nothing here approves anything: the business marks a
 * record as filed on its DLT portal, and Acalys verifies it. No India delivery provider exists yet,
 * so a Header is never shown as ready: the furthest it gets is "Delivery provider not configured".
 */

const INPUT = "w-full rounded-lg border border-zinc-800 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500";
const PRIMARY = "h-9 rounded-md bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40";
const SECONDARY = "h-9 rounded-md border border-zinc-700 px-3 text-sm text-white/80 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";
const TAGS: Array<{ tag: IndiaVariableTag; label: string }> = [
  { tag: "numeric", label: "Number (digits only)" },
  { tag: "alphanumeric", label: "Text (letters and numbers)" },
  { tag: "url", label: "Website link" },
  { tag: "urlott", label: "App or messenger link" },
  { tag: "cbn", label: "Callback number" },
  { tag: "email", label: "Email address" },
];
const TEMPLATE_CATEGORIES: Array<{ value: IndiaTemplateCategory; label: string }> = [
  { value: "transactional", label: "Transactional" },
  { value: "service_implicit", label: "Service (implicit consent)" },
  { value: "service_explicit", label: "Service (explicit consent)" },
  { value: "promotional", label: "Promotional" },
  { value: "government", label: "Government" },
];
const HEADER_CATEGORY_OF: Record<IndiaTemplateCategory, IndiaHeaderCategory> = {
  transactional: "transactional", service_implicit: "service", service_explicit: "service", promotional: "promotional", government: "government",
};

/** A record's state in plain words. An approval only the customer reported is never shown as one. */
export function recordLabel(registration: Pick<MessagingRegistration, "status" | "usable">): string {
  switch (registration.status) {
    case "draft": return "Draft";
    case "action_required": return "Action required";
    case "submitted": return "Filed, awaiting verification";
    case "pending": return "Under review";
    case "approved": return registration.usable ? "Verified" : "Approval not verified";
    case "rejected": return "Rejected";
    case "suspended": return "Suspended";
    case "expired": return "Expired";
    case "cancelled": return "Cancelled";
  }
}

/** A Header's readiness in plain words; "ready" is impossible without a delivery provider. */
export function headerReadinessLabel(item: Pick<IndiaReadiness, "status" | "reasons" | "transport">): string {
  if (item.reasons.includes("india_header_not_a_sender")) return "Choose a delivery account";
  if (item.status === "blocked" && item.reasons.includes("delivery_provider_not_implemented")) return "Delivery provider not configured";
  if (item.status === "pending") return "Registration under review";
  if (item.status === "blocked") return "Blocked";
  if (item.status === "ready" && item.transport.available) return "Messaging ready";
  return "Action required";
}

function problemsOf(error: unknown): string[] {
  if (!(error instanceof AcalysApiError)) return [];
  const problems = (error.details as { problems?: Array<{ field: string; code: string }> } | undefined)?.problems;
  return problems?.map((problem) => `${problem.field}: ${problem.code.replaceAll("_", " ")}`) ?? [];
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-white/[0.02] p-5">
      <h2 className="text-base font-medium text-white">{title}</h2>
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </section>
  );
}

function RecordRow({ name, detail, registration, onSubmit, busy, children }: {
  name: string; detail?: string; registration: MessagingRegistration; onSubmit: () => void; busy: boolean; children?: React.ReactNode;
}) {
  const tone = registration.usable ? "text-teal-300" : registration.status === "rejected" || registration.status === "suspended" ? "text-rose-300" : "text-amber-300";
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 px-3 py-2 text-sm">
      <span className="text-white">{name}</span>
      {detail ? <span className="text-xs text-white/45">{detail}</span> : null}
      <span className={cn("ml-auto text-xs", tone)}>{recordLabel(registration)}</span>
      {registration.status === "draft" ? (
        <button type="button" className={SECONDARY} disabled={busy} onClick={onSubmit}>Mark as filed on DLT</button>
      ) : null}
      {children}
    </li>
  );
}

type Data = {
  requirements: IndiaRequirements;
  readiness: IndiaReadiness[];
  entities: IndiaPrincipalEntity[];
  headers: IndiaHeader[];
  templates: IndiaContentTemplate[];
  chains: IndiaChain[];
  routes: IndiaRoute[];
  accounts: TelephonyProviderAccount[];
};

export function IndiaMessagingSetup() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    const [requirements, readiness, entities, headers, templates, chains, routes, accounts] = await Promise.all([
      indiaMessagingApi.requirements(signal), indiaMessagingApi.readiness(signal), indiaMessagingApi.principalEntities(signal),
      indiaMessagingApi.headers(signal), indiaMessagingApi.templates(signal), indiaMessagingApi.chains(signal), indiaMessagingApi.routes(signal),
      providerAccountsApi.list(signal),
    ]);
    if (signal?.aborted) return;
    setData({
      requirements, readiness: readiness.items, entities: entities.items, headers: headers.items, templates: templates.items,
      chains: chains.items, routes: routes.items, accounts,
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((cause: unknown) => { if (!controller.signal.aborted) setError(messageOf(cause)); });
    return () => controller.abort();
  }, [load]);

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
        <h1 className="text-xl font-medium text-white">India messaging setup</h1>
        <p className="mt-1 text-sm text-white/50">
          Commercial texts to Indian numbers go only from a registered Header, with a registered template, through a registered
          Telemarketer chain (TRAI DLT). Copy each ID from your DLT portal; Acalys verifies every record. Policy {data.requirements.policy.version}.
        </p>
        {data.requirements.deliveryProviders.length === 0 ? (
          <p className="mt-2 rounded-lg border border-amber-900 bg-amber-950/30 p-3 text-sm text-amber-200">
            No India delivery provider is available yet. You can prepare and verify everything here; nothing will be sent to Indian numbers until a provider is added.
          </p>
        ) : null}
      </header>

      {error ? (
        <div role="alert" className="rounded-lg border border-rose-900 bg-rose-950/30 p-3 text-sm text-rose-200">
          <p>{error}</p>
          {problems.length > 0 ? <ul className="mt-2 list-disc pl-5 text-xs">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul> : null}
        </div>
      ) : null}

      <Panel title="Headers and readiness">
        {data.readiness.length === 0 ? <p className="text-sm text-white/45">No Headers yet.</p> : (
          <ul role="list" aria-label="Header readiness" className="flex flex-col gap-3">
            {data.readiness.map((item) => (
              <li key={item.headerId} className="rounded-lg border border-zinc-800 p-3">
                <div className="flex items-center gap-2 text-sm">
                  <span className="font-medium text-white">{item.header}</span>
                  <span className="text-xs text-white/40">Outbound only</span>
                  <span className={cn("ml-auto text-xs", item.status === "ready" && item.transport.available ? "text-teal-300" : "text-amber-300")}>
                    {headerReadinessLabel(item)}
                  </span>
                </div>
                <div className="mt-2"><RequirementList requirements={item.requirements} /></div>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <PrincipalEntities data={data} busy={busy} act={act} />
      <Headers data={data} busy={busy} act={act} />
      <TemplateEditor data={data} busy={busy} act={act} />
      <ChainsAndRoutes data={data} busy={busy} act={act} />
    </div>
  );
}

type SectionProps = { data: Data; busy: boolean; act: (action: () => Promise<unknown>) => Promise<void> };

function PrincipalEntities({ data, busy, act }: SectionProps) {
  const [legalName, setLegalName] = useState("");
  const [entityId, setEntityId] = useState("");
  return (
    <Panel title="Principal Entity">
      <ul role="list" aria-label="Principal Entities" className="flex flex-col gap-2">
        {data.entities.map((entity) => (
          <RecordRow key={entity.id} name={entity.legalName} detail={entity.principalEntityId ?? "No DLT Entity ID yet"} registration={entity.registration}
            busy={busy} onSubmit={() => act(() => indiaMessagingApi.submit("principal-entities", entity.id))} />
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <input aria-label="Legal name" className={INPUT} placeholder="Legal name" value={legalName} onChange={(event) => setLegalName(event.target.value)} />
        <input aria-label="DLT Entity ID" className={INPUT} placeholder="DLT Entity ID (from your DLT portal)" value={entityId} onChange={(event) => setEntityId(event.target.value)} />
      </div>
      <button type="button" className={PRIMARY} disabled={busy || legalName.trim() === ""}
        onClick={() => act(() => indiaMessagingApi.createPrincipalEntity({ legalName: legalName.trim(), ...(entityId.trim() ? { principalEntityId: entityId.trim() } : {}) }))}>
        Add Principal Entity
      </button>
    </Panel>
  );
}

function Headers({ data, busy, act }: SectionProps) {
  const [entity, setEntity] = useState("");
  const [header, setHeader] = useState("");
  const [category, setCategory] = useState<IndiaHeaderCategory>("transactional");
  const [account, setAccount] = useState<Record<string, string>>({});
  const principalEntityId = entity || data.entities[0]?.id || "";
  return (
    <Panel title="Headers">
      <ul role="list" aria-label="Headers" className="flex flex-col gap-2">
        {data.headers.map((item) => (
          <RecordRow key={item.id} name={item.header} detail={item.category} registration={item.registration} busy={busy}
            onSubmit={() => act(() => indiaMessagingApi.submit("headers", item.id))}>
            {item.endpointId ? null : (
              <span className="flex w-full items-center gap-2">
                <select aria-label={`Delivery account for ${item.header}`} className={INPUT} value={account[item.id] ?? ""}
                  onChange={(event) => setAccount({ ...account, [item.id]: event.target.value })}>
                  <option value="">Delivery account…</option>
                  {data.accounts.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} ({candidate.provider})</option>)}
                </select>
                <button type="button" className={SECONDARY} disabled={busy || !account[item.id]}
                  onClick={() => act(() => indiaMessagingApi.setDelivery(item.id, account[item.id]!))}>Use</button>
              </span>
            )}
          </RecordRow>
        ))}
      </ul>
      <div className="grid grid-cols-3 gap-2">
        <select aria-label="Header Principal Entity" className={INPUT} value={principalEntityId} onChange={(event) => setEntity(event.target.value)}>
          {data.entities.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.legalName}</option>)}
        </select>
        <input aria-label="Header" className={INPUT} placeholder="Header (up to 11, no -T/-S suffix)" maxLength={11} value={header}
          onChange={(event) => setHeader(event.target.value)} />
        <select aria-label="Header category" className={INPUT} value={category} onChange={(event) => setCategory(event.target.value as IndiaHeaderCategory)}>
          <option value="transactional">Transactional</option><option value="service">Service</option>
          <option value="promotional">Promotional</option><option value="government">Government</option>
        </select>
      </div>
      <button type="button" className={PRIMARY} disabled={busy || !principalEntityId || header.trim() === ""}
        onClick={() => act(() => indiaMessagingApi.createHeader({ principalEntityId, header: header.trim(), category }))}>
        Add Header
      </button>
    </Panel>
  );
}

/**
 * The structured template editor: fixed text and tagged slots in order, checked by the backend as
 * they change. Characters, the thirty-percent rule and contiguity are the backend's to count.
 */
function TemplateEditor({ data, busy, act }: SectionProps) {
  const [headerId, setHeaderId] = useState("");
  const [category, setCategory] = useState<IndiaTemplateCategory>("transactional");
  const [segments, setSegments] = useState<IndiaSegment[]>([{ type: "fixed", value: "" }]);
  const [variables, setVariables] = useState<IndiaVariable[]>([]);
  const [checked, setCheck] = useState<IndiaStructureCheck | null>(null);
  const [preview, setPreview] = useState<{ id: string; values: Record<string, string>; result: IndiaTemplatePreview | null } | null>(null);
  const header = data.headers.find((candidate) => candidate.id === (headerId || data.headers[0]?.id)) ?? null;
  // An empty editor has nothing to check: an earlier verdict is not shown for it.
  const check = segments.some((segment) => segment.type === "variable" || segment.value !== "") ? checked : null;

  useEffect(() => {
    const filled = segments.filter((segment) => segment.type === "variable" || segment.value !== "");
    if (filled.length === 0) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      indiaMessagingApi.validateTemplate({ segments: filled, variables }).then((result) => { if (!controller.signal.aborted) setCheck(result); }).catch(() => setCheck(null));
    }, 300);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [segments, variables]);

  const addVariable = (tag: IndiaVariableTag) => {
    const key = `${tag}_${variables.length + 1}`;
    setVariables([...variables, { key, tag, maxLength: tag === "alphanumeric" ? 40 : 30 }]);
    setSegments([...segments, { type: "variable", key }, { type: "fixed", value: "" }]);
  };
  const removeVariable = (key: string) => {
    setVariables(variables.filter((variable) => variable.key !== key));
    setSegments(segments.filter((segment) => segment.type !== "variable" || segment.key !== key));
  };

  return (
    <Panel title="Content templates">
      <ul role="list" aria-label="Templates" className="flex flex-col gap-2">
        {data.templates.map((template) => (
          <RecordRow key={template.id} name={`${template.canonicalBody}`} detail={`v${template.version} · ${template.category}`} registration={template.registration}
            busy={busy} onSubmit={() => act(() => indiaMessagingApi.submit("templates", template.id))}>
            <span className="flex gap-2">
              <button type="button" className={SECONDARY} onClick={() => setPreview({ id: template.id, values: {}, result: null })}>Preview</button>
              {template.contentFrozen ? (
                <button type="button" className={SECONDARY} disabled={busy} onClick={() => act(() => indiaMessagingApi.newTemplateVersion(template.id))}>New version</button>
              ) : null}
            </span>
          </RecordRow>
        ))}
      </ul>

      {preview ? (
        <TemplatePreviewPanel template={data.templates.find((candidate) => candidate.id === preview.id)!} state={preview} setState={setPreview} />
      ) : null}

      <div className="grid grid-cols-2 gap-2">
        <select aria-label="Template Header" className={INPUT} value={header?.id ?? ""} onChange={(event) => setHeaderId(event.target.value)}>
          {data.headers.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.header}</option>)}
        </select>
        <select aria-label="Template category" className={INPUT} value={category} onChange={(event) => setCategory(event.target.value as IndiaTemplateCategory)}>
          {TEMPLATE_CATEGORIES.filter((option) => !header || HEADER_CATEGORY_OF[option.value] === header.category)
            .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <ol aria-label="Template structure" className="flex flex-col gap-2">
        {segments.map((segment, index) => segment.type === "fixed" ? (
          <li key={`fixed-${index}`}>
            <textarea aria-label={`Fixed text ${index + 1}`} className={INPUT} rows={2} placeholder="Fixed text, exactly as registered" value={segment.value}
              onChange={(event) => setSegments(segments.map((candidate, at) => (at === index ? { type: "fixed", value: event.target.value } : candidate)))} />
          </li>
        ) : (
          <li key={segment.key} className="flex items-center gap-2 rounded-lg border border-teal-900 px-3 py-2 text-xs text-teal-200">
            <span>{`{#${variables.find((variable) => variable.key === segment.key)?.tag}#}`}</span>
            <span className="text-white/50">{segment.key}</span>
            <button type="button" className="ml-auto text-white/60 hover:text-white" onClick={() => removeVariable(segment.key)}>Remove</button>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        {TAGS.map((option) => (
          <button key={option.tag} type="button" className={SECONDARY} onClick={() => addVariable(option.tag)}>+ {option.label}</button>
        ))}
      </div>
      {check ? (
        <div aria-label="Template check" className="rounded-lg border border-zinc-800 p-3 text-xs text-white/70">
          <p>{check.valid ? "This structure can be registered." : "This structure cannot be registered yet:"}</p>
          {check.problems.length > 0 ? <ul className="mt-1 list-disc pl-5 text-amber-300">{check.problems.map((problem) => <li key={`${problem.field}-${problem.code}`}>{problem.code.replaceAll("_", " ")}</li>)}</ul> : null}
          <p className="mt-1 text-white/45">
            {check.variableCount} variable{check.variableCount === 1 ? "" : "s"} · {Math.round(check.fixedRatio * 100)}% fixed content · {check.fixedEncoding}
          </p>
        </div>
      ) : null}
      <button type="button" className={PRIMARY} disabled={busy || !header || !check?.valid || category === "service_explicit"}
        onClick={() => act(async () => {
          await indiaMessagingApi.createTemplate({ headerId: header!.id, category, segments: segments.filter((segment) => segment.type === "variable" || segment.value !== ""), variables });
          setSegments([{ type: "fixed", value: "" }]); setVariables([]);
        })}>
        Save template draft
      </button>
      {category === "service_explicit" ? <p className="text-xs text-white/45">Explicit-consent service templates need a Consent Template; ask Acalys support to set one up.</p> : null}
    </Panel>
  );
}

function TemplatePreviewPanel({ template, state, setState }: {
  template: IndiaContentTemplate;
  state: { id: string; values: Record<string, string>; result: IndiaTemplatePreview | null };
  setState: (state: { id: string; values: Record<string, string>; result: IndiaTemplatePreview | null } | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div aria-label="Template preview" className="rounded-lg border border-zinc-800 p-3">
      <div className="grid grid-cols-2 gap-2">
        {template.variables.map((variable) => (
          <input key={variable.key} aria-label={`Value for ${variable.key}`} className={INPUT} placeholder={`${variable.key} (${variable.tag})`}
            value={state.values[variable.key] ?? ""} onChange={(event) => setState({ ...state, values: { ...state.values, [variable.key]: event.target.value } })} />
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        <button type="button" className={SECONDARY} onClick={() => {
          setError(null);
          indiaMessagingApi.previewTemplate(template.id, state.values).then((result) => setState({ ...state, result })).catch((cause: unknown) => setError(messageOf(cause)));
        }}>Render</button>
        <button type="button" className={SECONDARY} onClick={() => setState(null)}>Close</button>
      </div>
      {error ? <p role="alert" className="mt-2 text-xs text-rose-300">{error}</p> : null}
      {state.result ? (
        state.result.body !== null ? (
          <div className="mt-2 text-sm">
            <p className="whitespace-pre-wrap text-white">{state.result.body}</p>
            <p className="mt-1 text-xs text-white/45">{state.result.encoding?.encoding} · {state.result.encoding?.segments} segment{state.result.encoding?.segments === 1 ? "" : "s"} · Not sent</p>
          </div>
        ) : (
          <ul className="mt-2 list-disc pl-5 text-xs text-amber-300">
            {state.result.problems.map((problem) => <li key={`${problem.variable}-${problem.code}`}>{problem.variable}: {problem.code.replaceAll("_", " ")}</li>)}
          </ul>
        )
      ) : null}
    </div>
  );
}

function ChainsAndRoutes({ data, busy, act }: SectionProps) {
  const [aggregator, setAggregator] = useState("");
  const [delivery, setDelivery] = useState("");
  const principalEntityId = data.entities[0]?.id ?? "";
  const senders = data.headers.filter((header) => header.endpointId && !data.routes.some((route) => route.endpointId === header.endpointId));
  return (
    <Panel title="Telemarketer chain and route">
      <ul role="list" aria-label="Telemarketer chains" className="flex flex-col gap-2">
        {data.chains.map((chain) => (
          <RecordRow key={chain.id} name={chain.hops.map((hop) => `${hop.telemarketerName} (${hop.function})`).join(" → ")} registration={chain.registration}
            busy={busy} onSubmit={() => act(() => indiaMessagingApi.submit("telemarketer-chains", chain.id))}>
            {senders.map((header) => (
              <button key={header.id} type="button" className={SECONDARY} disabled={busy}
                onClick={() => act(() => indiaMessagingApi.createRoute({ headerId: header.id, telemarketerChainId: chain.id }))}>
                Route {header.header} through this chain
              </button>
            ))}
          </RecordRow>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <input aria-label="Aggregator Telemarketer" className={INPUT} placeholder="Aggregator Telemarketer (optional)" value={aggregator} onChange={(event) => setAggregator(event.target.value)} />
        <input aria-label="Delivery Telemarketer" className={INPUT} placeholder="Delivery Telemarketer" value={delivery} onChange={(event) => setDelivery(event.target.value)} />
      </div>
      <button type="button" className={PRIMARY} disabled={busy || !principalEntityId || delivery.trim() === ""}
        onClick={() => act(() => indiaMessagingApi.createChain({
          principalEntityId,
          hops: [
            ...(aggregator.trim() ? [{ function: "aggregator" as const, telemarketerName: aggregator.trim() }] : []),
            { function: "delivery" as const, telemarketerName: delivery.trim() },
          ],
        }))}>
        Add chain
      </button>
      {data.routes.length > 0 ? (
        <ul role="list" aria-label="Routes" className="flex flex-col gap-1 text-xs text-white/60">
          {data.routes.map((route) => (
            <li key={route.id}>
              {data.headers.find((header) => header.endpointId === route.endpointId)?.header ?? route.endpointId}: domestic route,{" "}
              {route.status === "ready" ? "verified by Acalys" : "awaiting verification by Acalys"}
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}
