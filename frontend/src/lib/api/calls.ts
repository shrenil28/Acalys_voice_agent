import { api } from "@/lib/api/client";

export type ApiCallStatus = "scheduled" | "queued" | "ringing" | "in-progress" | "forwarding" | "ended";
export type ApiCallType = "webCall" | "outboundPhoneCall" | "inboundPhoneCall";

export type DashboardCall = {
  id: string;
  orgId: string;
  type: ApiCallType;
  status: ApiCallStatus;
  assistantId: string;
  squadId?: string;
  assistantVersion?: string;
  resolvedAssistantVersionId?: string;
  resolvedAssistantVersion?: string;
  phoneNumberId?: string;
  customer?: {
    number: string;
    numberE164CheckEnabled: boolean;
    name?: string;
    email?: string;
    externalId?: string;
  };
  assistantOverrides: Record<string, unknown>;
  /**
   * What this call produced.
   *
   * The four structured-output maps are kept apart on purpose: succeeded, gated by conditions,
   * failed, and still running are four different things, and a single map would force the UI to
   * render a skipped output as a blank result.
   */
  artifact?: {
    variableValues?: Record<string, unknown>;
    structuredOutputs?: Record<string, { name: string; result: unknown }>;
    skippedStructuredOutputs?: Record<string, { name: string; unmetCondition: unknown; reason: string }>;
    failedStructuredOutputs?: Record<string, { name: string; failureCode: string; message: string }>;
    pendingStructuredOutputs?: Record<string, { name: string; state: string }>;
    structuredOutputsLastUpdatedAt?: string;
  };
  schedulePlan?: { earliestAt: string; latestAt?: string };
  cost: number;
  duration: number | null;
  endedReason?: string;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
  assistantName: string;
  assistantDeleted: boolean;
  squadName: string | null;
  squadDeleted: boolean;
  phoneNumber: string | null;
  phoneNumberName: string | null;
  phoneNumberDeleted: boolean;
};

export type WebRuntimeAdmission = {
  sessionId: string;
  provider: "livekit";
  serverUrl: string;
  participantToken: string;
  expiresAt: string;
};

export async function createWebCall(
  target: { assistantId: string } | { squadId: string },
  variableValues: Record<string, string>,
): Promise<{ id: string }> {
  return api.post<{ id: string }>("/calls", {
    ...target,
    transport: { type: "web" },
    assistantOverrides: { variableValues },
  });
}

export async function admitWebCall(callId: string): Promise<WebRuntimeAdmission> {
  return api.post<WebRuntimeAdmission>(`/calls/${encodeURIComponent(callId)}/web-session`, {});
}

export type CallsListQuery = {
  id?: string;
  assistantIds?: string[];
  squadIds?: string[];
  phoneNumberIds?: string[];
  statuses?: ApiCallStatus[];
  types?: ApiCallType[];
  customerPhone?: string;
  endedReasons?: string[];
  createdAtGt?: string;
  createdAtGe?: string;
  createdAtLt?: string;
  createdAtLe?: string;
  startedAtGt?: string;
  startedAtGe?: string;
  startedAtLt?: string;
  startedAtLe?: string;
  durationMin?: number;
  durationMax?: number;
  costMin?: number;
  costMax?: number;
  sortBy?: "createdAt" | "startedAt" | "duration" | "cost";
  sortDir?: "asc" | "desc";
  cursor?: string;
  limit?: number;
};

export type CallFilterOptionKind = "assistant" | "squad" | "phoneNumber" | "endedReason";
export type CallFilterOption = { id: string; label: string; deleted?: boolean };

function appendList(params: URLSearchParams, key: string, values: string[] | undefined): void {
  if (values?.length) params.set(key, values.join(","));
}

function normalizedList(values: string[] | undefined): string[] | undefined {
  return values?.length ? [...new Set(values)].sort() : undefined;
}

export async function listDashboardCalls(
  query: CallsListQuery,
  signal?: AbortSignal,
): Promise<{ items: DashboardCall[]; nextCursor?: string; hasMore: boolean; totalCount: number }> {
  const params = new URLSearchParams();
  if (query.id) params.set("id", query.id);
  appendList(params, "assistantIds", query.assistantIds);
  appendList(params, "squadIds", normalizedList(query.squadIds));
  appendList(params, "phoneNumberIds", query.phoneNumberIds);
  appendList(params, "statuses", query.statuses);
  appendList(params, "types", query.types);
  if (query.customerPhone) params.set("customerPhone", query.customerPhone);
  appendList(params, "endedReasons", query.endedReasons);

  for (const key of [
    "createdAtGt",
    "createdAtGe",
    "createdAtLt",
    "createdAtLe",
    "startedAtGt",
    "startedAtGe",
    "startedAtLt",
    "startedAtLe",
  ] as const) {
    const value = query[key];
    if (value) params.set(key, value);
  }

  for (const key of ["durationMin", "durationMax", "costMin", "costMax", "limit"] as const) {
    const value = query[key];
    if (value !== undefined) params.set(key, String(value));
  }

  if (query.sortBy) params.set("sortBy", query.sortBy);
  if (query.sortDir) params.set("sortDir", query.sortDir);
  if (query.cursor) params.set("cursor", query.cursor);

  const suffix = params.size ? `?${params.toString()}` : "";
  const response = await api.getMeta<DashboardCall[]>(`/calls${suffix}`, signal ? { signal } : undefined);
  const nextCursor = response.headers.get("x-next-cursor") ?? undefined;

  return {
    items: response.data,
    nextCursor,
    hasMore: response.headers.get("x-has-more") === "true" || Boolean(nextCursor),
    totalCount: Number(response.headers.get("x-total-count") ?? response.data.length),
  };
}

export async function getDashboardCall(id: string, signal?: AbortSignal): Promise<DashboardCall> {
  return (await api.getMeta<DashboardCall>(`/calls/${encodeURIComponent(id)}`, signal ? { signal } : undefined)).data;
}

export async function listCallFilterOptions(
  kind: CallFilterOptionKind,
  options: { q?: string; cursor?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<{ items: CallFilterOption[]; nextCursor?: string; hasMore: boolean }> {
  const params = new URLSearchParams({ kind });
  if (options.q) params.set("q", options.q);
  if (options.cursor) params.set("cursor", options.cursor);
  params.set("limit", String(options.limit ?? 25));

  const response = await api.getMeta<CallFilterOption[]>(
    `/logs/calls/filter-options?${params.toString()}`,
    options.signal ? { signal: options.signal } : undefined,
  );
  const nextCursor = response.headers.get("x-next-cursor") ?? undefined;

  return {
    items: response.data,
    nextCursor,
    hasMore: response.headers.get("x-has-more") === "true" || Boolean(nextCursor),
  };
}

export async function hydrateCallFilterOptions(
  kind: CallFilterOptionKind,
  ids: string[],
  signal?: AbortSignal,
): Promise<CallFilterOption[]> {
  const normalized = normalizedList(ids);
  if (!normalized?.length) return [];
  const params = new URLSearchParams({ kind, ids: normalized.join(",") });
  return (await api.getMeta<CallFilterOption[]>(
    `/logs/calls/filter-options/selected?${params.toString()}`,
    signal ? { signal } : undefined,
  )).data;
}
