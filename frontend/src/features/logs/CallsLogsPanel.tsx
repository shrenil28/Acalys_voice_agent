"use client";

/**
 * Account-wide Calls log. Unlike the still-fixture-backed sibling tabs, Calls
 * is fully server controlled: filters, sorting and cursor pagination are sent
 * to the dashboard API and the detail dialog reads only persisted Call fields.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CALL_LOG_TYPES, type CallLogRow, type CallLogType } from "@/types/acalys-logs";
import { useAuth } from "@/features/auth/AuthProvider";
import { useLogFilters } from "@/features/logs/use-logs";
import { useUrlDebouncedString, useUrlList, useUrlNumber } from "@/lib/url-state";
import { ROWS_PER_PAGE_VALUES } from "./log-primitives";
import { useUrlSort } from "@/features/logs/use-url-sort";
import { shortenId } from "@/lib/seeded-random";
import {
  getDashboardCall,
  hydrateCallFilterOptions,
  listCallFilterOptions,
  listDashboardCalls,
  type ApiCallStatus,
  type ApiCallType,
  type CallFilterOption,
  type CallFilterOptionKind,
  type CallsListQuery,
  type DashboardCall,
} from "@/lib/api/calls";
import { formatCurrency, formatDuration } from "../metrics/metrics-aggregate";
import { RangePicker } from "@/components/dashboard/RangePicker";
import { CallDetailPanel } from "./CallDetailPanel";
import { LogsFilterRow } from "./LogsFilterRow";
import { LogsDataTable, type LogColumn, type LogSort } from "./LogsDataTable";
import { MultiSelectFilter, TextFilter } from "./log-primitives";
import {
  EndedReasonChip,
  IdCell,
  MutedCell,
  NumberCell,
  OwnerCell,
  TimeCell,
  TypeChip,
} from "./log-cells";

const FILTERS = [
  "Time Range",
  "Call ID",
  "Assistants",
  "Squads",
  "Phone Numbers",
  "Call Types",
  "Customer Phone Number",
  "Ended Reason",
  "Call Status",
];
const DEFAULT_FILTERS = FILTERS.slice(0, 7);

const API_TYPE_TO_LOG: Record<ApiCallType, CallLogType> = {
  inboundPhoneCall: "Inbound Phone Call",
  outboundPhoneCall: "Outbound Phone Call",
  webCall: "Web Call",
};
const LOG_TYPE_TO_API: Record<CallLogType, ApiCallType> = {
  "Inbound Phone Call": "inboundPhoneCall",
  "Outbound Phone Call": "outboundPhoneCall",
  "Web Call": "webCall",
};

const CALL_STATUS_OPTIONS: Array<{ id: ApiCallStatus; label: string }> = [
  { id: "scheduled", label: "Scheduled" },
  { id: "queued", label: "Queued" },
  { id: "ringing", label: "Ringing" },
  { id: "in-progress", label: "In Progress" },
  { id: "forwarding", label: "Forwarding" },
  { id: "ended", label: "Ended" },
];

/** The status ids, for validating what arrives on the URL against what the filter offers. */
const CALL_STATUS_IDS = CALL_STATUS_OPTIONS.map((option) => option.id);

function callToRow(call: DashboardCall): CallLogRow {
  return {
    id: call.id,
    shortId: shortenId(call.id),
    owner: call.squadId
      ? {
          kind: "squad",
          id: call.squadId,
          name: call.squadName ?? call.squadId,
          version: "—",
        }
      : {
          kind: "assistant",
          id: call.assistantId,
          name: call.assistantName,
          version: call.resolvedAssistantVersion ?? call.assistantVersion ?? "—",
        },
    assistantPhone: call.phoneNumber,
    customerPhone: call.customer?.number ?? null,
    type: API_TYPE_TO_LOG[call.type],
    endedReason: call.endedReason ?? null,
    startedAt: call.startedAt,
    durationSec: call.duration,
    cost: call.cost,
    createdAt: call.createdAt,
    status: call.status,
  };
}

const COLUMNS: LogColumn<CallLogRow>[] = [
  { key: "Call ID", width: 105, render: (row) => <IdCell value={row.shortId} title={row.id} /> },
  { key: "Assistant / Squad", width: 165, render: (row) => <OwnerCell owner={row.owner} /> },
  { key: "Assistant Phone Number", width: 185, render: (row) => <MutedCell value={row.assistantPhone} /> },
  { key: "Customer Phone Number", width: 185, render: (row) => <MutedCell value={row.customerPhone} /> },
  { key: "Version", width: 85, render: (row) => <MutedCell value={row.owner.version === "—" ? null : row.owner.version} /> },
  { key: "Type", width: 105, render: (row) => <TypeChip type={row.type} /> },
  { key: "Ended Reason", width: 135, render: (row) => <EndedReasonChip reason={row.endedReason} /> },
  {
    key: "Start Time",
    header: "Start Time (UTC)",
    width: 185,
    sortValue: (row) => row.startedAt ? Date.parse(row.startedAt) : null,
    render: (row) => <TimeCell value={row.startedAt} />,
  },
  {
    key: "Duration",
    width: 105,
    sortValue: (row) => row.durationSec,
    render: (row) => <NumberCell value={row.durationSec === null ? "—" : formatDuration(row.durationSec)} />,
  },
  {
    key: "Cost",
    width: 85,
    sortValue: (row) => row.cost,
    render: (row) => <NumberCell value={formatCurrency(row.cost)} />,
  },
];
const COLUMN_KEYS = COLUMNS.map((column) => column.key);

function useDebounced<T>(value: T, delay = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

function displayOption(option: CallFilterOption): { id: string; label: string } {
  return { id: option.id, label: option.deleted ? `${option.label} (deleted)` : option.label };
}

export function useRemoteCallOptions(kind: CallFilterOptionKind, selected: string[]) {
  const auth = useAuth();
  const organizationId = auth.session?.organization.id ?? null;
  const scope = organizationId ? `${organizationId}:${kind}` : null;
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query);
  const [items, setItems] = useState<CallFilterOption[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [, setCacheRevision] = useState(0);
  const cache = useRef(new Map<string, CallFilterOption>());
  const cacheScope = useRef<string | null>(scope);
  const itemsScope = useRef<string | null>(null);
  const errorScope = useRef<string | null>(null);
  const loadMoreController = useRef<AbortController | null>(null);

  if (cacheScope.current !== scope) {
    cacheScope.current = scope;
    cache.current.clear();
    itemsScope.current = null;
    errorScope.current = null;
  }

  useEffect(() => {
    loadMoreController.current?.abort();
    loadMoreController.current = null;
    if (!scope) return;
    const requestScope = scope;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    errorScope.current = requestScope;
    listCallFilterOptions(kind, { q: debouncedQuery, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted || cacheScope.current !== requestScope) return;
        for (const item of result.items) cache.current.set(item.id, item);
        itemsScope.current = requestScope;
        setItems(result.items);
        setNextCursor(result.nextCursor);
        setCacheRevision((value) => value + 1);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || cacheScope.current !== requestScope) return;
        itemsScope.current = requestScope;
        setItems([]);
        setNextCursor(undefined);
        errorScope.current = requestScope;
        setError(cause instanceof Error ? cause.message : "Unable to load options.");
      })
      .finally(() => {
        if (!controller.signal.aborted && cacheScope.current === requestScope) setLoading(false);
      });
    return () => controller.abort();
  }, [kind, debouncedQuery, retryNonce, scope]);

  const selectedIds = useMemo(
    () => [...new Set(selected.map((id) => id.trim()).filter(Boolean))].sort(),
    [selected],
  );

  useEffect(() => {
    if (!scope || selectedIds.length === 0) return;
    const requestScope = scope;
    const controller = new AbortController();
    hydrateCallFilterOptions(kind, selectedIds, controller.signal)
      .then((hydrated) => {
        if (controller.signal.aborted || cacheScope.current !== requestScope) return;
        const returnedIds = new Set(hydrated.map((item) => item.id));
        for (const id of selectedIds) {
          if (!returnedIds.has(id)) cache.current.delete(id);
        }
        for (const item of hydrated) cache.current.set(item.id, item);
        setCacheRevision((value) => value + 1);
      })
      .catch(() => {
        // Selection remains usable by ID if authoritative label hydration is temporarily unavailable.
        // Search-option errors stay independent and continue to use the normal Retry UI.
      });
    return () => controller.abort();
  }, [kind, scope, selectedIds]);

  const loadMore = useCallback(async () => {
    if (!scope || itemsScope.current !== scope || !nextCursor || loading) return;
    loadMoreController.current?.abort();
    const requestScope = scope;
    const controller = new AbortController();
    loadMoreController.current = controller;
    setLoading(true);
    setError(null);
    errorScope.current = requestScope;
    try {
      const result = await listCallFilterOptions(kind, { q: debouncedQuery, cursor: nextCursor, signal: controller.signal });
      if (controller.signal.aborted || cacheScope.current !== requestScope) return;
      for (const item of result.items) cache.current.set(item.id, item);
      itemsScope.current = requestScope;
      setItems((current) => {
        const merged = new Map(current.map((item) => [item.id, item]));
        for (const item of result.items) merged.set(item.id, item);
        return [...merged.values()];
      });
      setNextCursor(result.nextCursor);
      setCacheRevision((value) => value + 1);
    } catch (cause) {
      if (!controller.signal.aborted && cacheScope.current === requestScope) {
        errorScope.current = requestScope;
        setError(cause instanceof Error ? cause.message : "Unable to load more options.");
      }
    } finally {
      if (loadMoreController.current === controller) {
        loadMoreController.current = null;
        if (cacheScope.current === requestScope) setLoading(false);
      }
    }
  }, [kind, debouncedQuery, nextCursor, loading, scope]);

  useEffect(() => () => loadMoreController.current?.abort(), []);

  const selectedOptions = selectedIds.map((id) =>
    displayOption(cache.current.get(id) ?? { id, label: id }),
  );
  const visibleItems = itemsScope.current === scope ? items : [];
  return {
    options: visibleItems.map(displayOption),
    selectedOptions,
    loading,
    error: errorScope.current === scope ? error : null,
    hasMore: itemsScope.current === scope && Boolean(nextCursor),
    setQuery,
    loadMore,
    retry: () => setRetryNonce((value) => value + 1),
  };
}

function backendSort(sort: LogSort | null): Pick<CallsListQuery, "sortBy" | "sortDir"> {
  if (!sort) return { sortBy: "createdAt", sortDir: "desc" };
  if (sort.key === "Start Time") return { sortBy: "startedAt", sortDir: sort.dir };
  if (sort.key === "Duration") return { sortBy: "duration", sortDir: sort.dir };
  if (sort.key === "Cost") return { sortBy: "cost", sortDir: sort.dir };
  return { sortBy: "createdAt", sortDir: "desc" };
}

function parseSquadUrlState(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))].sort();
}

export function CallsLogsPanel() {
  const filters = useLogFilters({
    defaultPreset: "7d",
    defaultActiveFilters: DEFAULT_FILTERS,
    defaultColumns: COLUMN_KEYS,
    clock: "real",
  });
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // On the URL, so a reload returns the filtered view rather than an unfiltered one. The two
  // text filters debounce before writing, so typing does not put a navigation between each
  // character.
  const [callId, setCallId] = useUrlDebouncedString("callId");
  // Deliberately NOT on the URL. A customer's phone number in the query string leaks through
  // shared links, browser history and referrers -- sensitive data exposure (CWE-598) rather
  // than a convenience trade. It is the one filter that does not survive a reload, and that
  // is the correct trade for PII.
  const [customerPhone, setCustomerPhone] = useState("");
  const [phoneNumbers, setPhoneNumbers] = useUrlList("phoneNumbers");
  // Allowlisted: these values are put straight into the Calls query, so `?types=invalid`
  // would otherwise map to undefined and `?statuses=invalid` would reach the API. The
  // allowlist exists on the hook for exactly this and was going unused here.
  const [types, setTypes] = useUrlList<CallLogType>("types", CALL_LOG_TYPES);
  const [reasons, setReasons] = useUrlList("reasons");
  const [statuses, setStatuses] = useUrlList<ApiCallStatus>("statuses", CALL_STATUS_IDS);
  const [sort, setSort] = useUrlSort("sort");
  const [pageSize, setPageSize] = useUrlNumber("size", 25, ROWS_PER_PAGE_VALUES);
  const [pageState, setPageState] = useState<{ identity: string; cursor?: string; history: Array<string | undefined> }>({ identity: "", history: [] });
  const [rawRows, setRawRows] = useState<DashboardCall[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [detail, setDetail] = useState<DashboardCall | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  const squads = useMemo(() => parseSquadUrlState(searchParams.get("squads")), [searchParams]);
  const setSquads = useCallback((next: string[]) => {
    const normalized = [...new Set(next.map((value) => value.trim()).filter(Boolean))].sort();
    const params = new URLSearchParams(searchParams.toString());
    if (normalized.length) params.set("squads", normalized.join(","));
    else params.delete("squads");
    setPageState({ identity: "", history: [] });
    const search = params.toString();
    router.push(search ? `${pathname}?${search}` : pathname, { scroll: false });
  }, [pathname, router, searchParams]);

  const active = useCallback((name: string) => filters.activeFilters.includes(name), [filters.activeFilters]);
  const debouncedCallId = useDebounced(callId.trim());
  const debouncedCustomerPhone = useDebounced(customerPhone.trim());

  const assistantOptions = useRemoteCallOptions("assistant", filters.owners);
  const squadOptions = useRemoteCallOptions("squad", squads);
  const phoneOptions = useRemoteCallOptions("phoneNumber", phoneNumbers);
  const reasonOptions = useRemoteCallOptions("endedReason", reasons);

  const queryBase = useMemo<CallsListQuery>(() => {
    const query: CallsListQuery = { ...backendSort(sort) };
    if (active("Time Range")) {
      query.createdAtGe = filters.range.start;
      query.createdAtLt = filters.range.end;
    }
    if (active("Call ID") && debouncedCallId) query.id = debouncedCallId;
    if (active("Assistants") && filters.owners.length) query.assistantIds = filters.owners;
    if (active("Squads") && squads.length) query.squadIds = squads;
    if (active("Phone Numbers") && phoneNumbers.length) query.phoneNumberIds = phoneNumbers;
    if (active("Call Types") && types.length) query.types = types.map((type) => LOG_TYPE_TO_API[type]);
    if (active("Customer Phone Number") && debouncedCustomerPhone) query.customerPhone = debouncedCustomerPhone;
    if (active("Ended Reason") && reasons.length) query.endedReasons = reasons;
    if (active("Call Status") && statuses.length) query.statuses = statuses;
    return query;
  }, [active, sort, filters.range.start, filters.range.end, filters.owners, squads, debouncedCallId, phoneNumbers, types, debouncedCustomerPhone, reasons, statuses]);

  const queryIdentity = useMemo(() => JSON.stringify({ ...queryBase, limit: pageSize }), [queryBase, pageSize]);

  const effectiveCursor = pageState.identity === queryIdentity ? pageState.cursor : undefined;
  const effectiveHistory = useMemo(
    () => (pageState.identity === queryIdentity ? pageState.history : []),
    [pageState.identity, pageState.history, queryIdentity],
  );

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setLoading(true);
    });

    listDashboardCalls({ ...queryBase, limit: pageSize, cursor: effectiveCursor }, controller.signal)
      .then((result) => {
        if (cancelled) return;
        // Concurrent deletion can invalidate the last cursor page. Walk back one page rather than
        // showing a blank page whose total count says data still exists.
        if (result.items.length === 0 && effectiveHistory.length > 0 && result.totalCount > 0) {
          const history = effectiveHistory.slice(0, -1);
          setPageState({ identity: queryIdentity, cursor: history.at(-1), history });
          return;
        }
        setRawRows(result.items);
        setNextCursor(result.nextCursor);
        setTotalCount(Number.isFinite(result.totalCount) ? result.totalCount : result.items.length);
        setListError(null);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setRawRows([]);
        setTotalCount(0);
        setListError(cause instanceof Error ? cause.message : "Unable to load Calls.");
        setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [queryBase, pageSize, queryIdentity, effectiveCursor, effectiveHistory, retryNonce]);

  const rows = useMemo(() => rawRows.map(callToRow), [rawRows]);
  const openCallId = searchParams.get("call");

  const setOpenCallId = useCallback((id: string | null) => {
    const params = new URLSearchParams(searchParams.toString());
    if (id) params.set("call", id);
    else params.delete("call");
    const search = params.toString();
    router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
  }, [pathname, router, searchParams]);

  useEffect(() => {
    if (!openCallId) return;
    let disposed = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const poll = async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const next = await getDashboardCall(openCallId, controller.signal);
        if (disposed) return;
        setDetail(next);
        setDetailError(null);
        if (next.status !== "ended") timer = window.setTimeout(poll, 3000);
      } catch (cause) {
        if (disposed || controller.signal.aborted) return;
        setDetailError(cause instanceof Error ? cause.message : "Unable to load Call details.");
      }
    };
    void poll();
    return () => {
      disposed = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [openCallId]);

  const displayedDetail = openCallId
    ? detail?.id === openCallId ? detail : rawRows.find((call) => call.id === openCallId) ?? null
    : null;
  const openIndex = openCallId ? rawRows.findIndex((call) => call.id === openCallId) : -1;

  const control = (name: string) => {
    switch (name) {
      case "Time Range":
        return (
          <RangePicker
            preset={filters.preset}
            label={filters.presetLabel}
            range={filters.range}
            bounds={filters.rangeBounds}
            onPreset={filters.setPreset}
            onCustom={filters.applyCustomRange}
            align="left"
            triggerClassName="min-w-0 w-full"
          />
        );
      case "Call ID":
        return <TextFilter label="Call ID" value={callId} onChange={setCallId} />;
      case "Assistants":
        return (
          <MultiSelectFilter
            label="Assistants"
            options={assistantOptions.options}
            selectedOptions={assistantOptions.selectedOptions}
            selected={filters.owners}
            onChange={filters.setOwners}
            searchPlaceholder="Search assistants..."
            emptyText="No results found."
            remoteSearch
            onRemoteSearch={assistantOptions.setQuery}
            loading={assistantOptions.loading}
            error={assistantOptions.error}
            onRetry={assistantOptions.retry}
            hasMore={assistantOptions.hasMore}
            onLoadMore={assistantOptions.loadMore}
          />
        );
      case "Squads":
        return (
          <MultiSelectFilter
            label="Squads"
            options={squadOptions.options}
            selectedOptions={squadOptions.selectedOptions}
            selected={squads}
            onChange={setSquads}
            searchPlaceholder="Search squads..."
            emptyText="No results found."
            remoteSearch
            onRemoteSearch={squadOptions.setQuery}
            loading={squadOptions.loading}
            error={squadOptions.error}
            onRetry={squadOptions.retry}
            hasMore={squadOptions.hasMore}
            onLoadMore={squadOptions.loadMore}
          />
        );
      case "Phone Numbers":
        return (
          <MultiSelectFilter
            label="Phone Numbers"
            options={phoneOptions.options}
            selectedOptions={phoneOptions.selectedOptions}
            selected={phoneNumbers}
            onChange={setPhoneNumbers}
            searchPlaceholder="Search phone numbers..."
            emptyText="No results found."
            remoteSearch
            onRemoteSearch={phoneOptions.setQuery}
            loading={phoneOptions.loading}
            error={phoneOptions.error}
            onRetry={phoneOptions.retry}
            hasMore={phoneOptions.hasMore}
            onLoadMore={phoneOptions.loadMore}
          />
        );
      case "Call Types":
        return (
          <MultiSelectFilter
            label="Call Types"
            options={CALL_LOG_TYPES.map((type) => ({ id: type, label: type }))}
            selected={types}
            onChange={(next) => setTypes(next as CallLogType[])}
          />
        );
      case "Customer Phone Number":
        return <TextFilter label="Customer Phone Number" value={customerPhone} onChange={setCustomerPhone} />;
      case "Ended Reason":
        return (
          <MultiSelectFilter
            label="Ended Reason"
            options={reasonOptions.options}
            selectedOptions={reasonOptions.selectedOptions}
            selected={reasons}
            onChange={setReasons}
            searchPlaceholder="Search ended reasons..."
            emptyText="No results found."
            remoteSearch
            onRemoteSearch={reasonOptions.setQuery}
            loading={reasonOptions.loading}
            error={reasonOptions.error}
            onRetry={reasonOptions.retry}
            hasMore={reasonOptions.hasMore}
            onLoadMore={reasonOptions.loadMore}
          />
        );
      case "Call Status":
        return (
          <MultiSelectFilter
            label="Call Status"
            options={CALL_STATUS_OPTIONS}
            selected={statuses}
            onChange={(next) => setStatuses(next as ApiCallStatus[])}
          />
        );
      default:
        return null;
    }
  };

  return (
    <>
      <LogsFilterRow
        available={FILTERS}
        active={filters.activeFilters}
        onToggleFilter={filters.toggleFilter}
        columns={COLUMN_KEYS}
        visibleColumns={filters.columns}
        onToggleColumn={filters.toggleColumn}
        render={control}
      />
      {listError ? (
        <div className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-md border border-rose-900/40 bg-rose-950/20 px-3 py-2 text-sm text-rose-200/80">
          <span>{listError}</span>
          <button type="button" onClick={() => setRetryNonce((value) => value + 1)} className="cursor-pointer text-xs text-white/70 hover:text-white">Retry</button>
        </div>
      ) : null}
      <LogsDataTable
        rows={rows}
        columns={COLUMNS}
        visibleKeys={filters.columns}
        rowKey={(row) => row.id}
        loading={loading}
        server={{
          sort,
          onSort: setSort,
          pageSize,
          onPageSize: setPageSize,
          pageIndex: effectiveHistory.length,
          totalCount,
          hasNext: Boolean(nextCursor),
          canPrevious: effectiveHistory.length > 0,
          onNext: () => {
            if (!nextCursor) return;
            setPageState({
              identity: queryIdentity,
              cursor: nextCursor,
              history: [...effectiveHistory, effectiveCursor],
            });
          },
          onPrevious: () => {
            if (effectiveHistory.length === 0) return;
            const history = effectiveHistory.slice(0, -1);
            setPageState({
              identity: queryIdentity,
              cursor: history.at(-1),
              history,
            });
          },
        }}
        empty={{
          title: "No call logs available",
          body: "There are no Calls matching the active server filters.",
          icon: true,
        }}
        onRowClick={(row) => setOpenCallId(row.id)}
      />
      {displayedDetail ? (
        <CallDetailPanel
          key={displayedDetail.id}
          call={displayedDetail}
          onClose={() => setOpenCallId(null)}
          onPrev={openIndex > 0 ? () => setOpenCallId(rawRows[openIndex - 1]!.id) : undefined}
          onNext={openIndex >= 0 && openIndex < rawRows.length - 1 ? () => setOpenCallId(rawRows[openIndex + 1]!.id) : undefined}
        />
      ) : openCallId && detailError ? (
        <div className="fixed bottom-6 right-6 z-[100] max-w-sm rounded-md border border-rose-900/50 bg-[#202025] px-4 py-3 text-sm text-rose-200 shadow-2xl">
          <p>{detailError}</p>
          <button type="button" onClick={() => setOpenCallId(null)} className="mt-2 cursor-pointer text-xs text-white/60 hover:text-white">Close</button>
        </div>
      ) : null}
    </>
  );
}