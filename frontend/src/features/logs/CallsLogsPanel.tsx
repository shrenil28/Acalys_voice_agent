"use client";

/**
 * Account-wide Calls log. Unlike the still-fixture-backed sibling tabs, Calls
 * is fully server controlled: filters, sorting and cursor pagination are sent
 * to the dashboard API and the detail dialog reads only persisted Call fields.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CALL_LOG_TYPES, type CallLogRow, type CallLogType } from "@/types/acalys-logs";
import { useLogFilters } from "@/features/logs/use-logs";
import { shortenId } from "@/lib/seeded-random";
import {
  getDashboardCall,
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

function callToRow(call: DashboardCall): CallLogRow {
  return {
    id: call.id,
    shortId: shortenId(call.id),
    owner: {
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

function useRemoteCallOptions(kind: CallFilterOptionKind, selected: string[]) {
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query);
  const [items, setItems] = useState<CallFilterOption[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const cache = useRef(new Map<string, CallFilterOption>());

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    listCallFilterOptions(kind, { q: debouncedQuery, signal: controller.signal })
      .then((result) => {
        for (const item of result.items) cache.current.set(item.id, item);
        setItems(result.items);
        setNextCursor(result.nextCursor);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setItems([]);
        setNextCursor(undefined);
        setError(cause instanceof Error ? cause.message : "Unable to load options.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [kind, debouncedQuery, retryNonce]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loading) return;
    setLoading(true);
    setError(null);
    try {
      const result = await listCallFilterOptions(kind, { q: debouncedQuery, cursor: nextCursor });
      for (const item of result.items) cache.current.set(item.id, item);
      setItems((current) => {
        const merged = new Map(current.map((item) => [item.id, item]));
        for (const item of result.items) merged.set(item.id, item);
        return [...merged.values()];
      });
      setNextCursor(result.nextCursor);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load more options.");
    } finally {
      setLoading(false);
    }
  }, [kind, debouncedQuery, nextCursor, loading]);

  const selectedOptions = selected.map((id) => cache.current.get(id) ?? { id, label: id });
  return {
    options: items.map(displayOption),
    selectedOptions: selectedOptions.map(displayOption),
    loading,
    error,
    hasMore: Boolean(nextCursor),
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

  const [squads, setSquads] = useState<string[]>([]);
  const [callId, setCallId] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [phoneNumbers, setPhoneNumbers] = useState<string[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [reasons, setReasons] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<ApiCallStatus[]>([]);
  const [sort, setSort] = useState<LogSort | null>(null);
  const [pageSize, setPageSize] = useState(25);
  const [pagination, setPagination] = useState<{ identity: string; cursor?: string; history: Array<string | undefined> }>({ identity: "", history: [] });
  const [rawRows, setRawRows] = useState<DashboardCall[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [detail, setDetail] = useState<DashboardCall | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  const active = useCallback((name: string) => filters.activeFilters.includes(name), [filters.activeFilters]);
  const debouncedCallId = useDebounced(callId.trim());
  const debouncedCustomerPhone = useDebounced(customerPhone.trim());

  const assistantOptions = useRemoteCallOptions("assistant", filters.owners);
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
    // Squad stays visually present but has no backend criterion until Calls own a real squadId.
    if (active("Phone Numbers") && phoneNumbers.length) query.phoneNumberIds = phoneNumbers;
    if (active("Call Types") && types.length) query.types = types.map((type) => LOG_TYPE_TO_API[type as CallLogType]);
    if (active("Customer Phone Number") && debouncedCustomerPhone) query.customerPhone = debouncedCustomerPhone;
    if (active("Ended Reason") && reasons.length) query.endedReasons = reasons;
    if (active("Call Status") && statuses.length) query.statuses = statuses;
    return query;
  }, [active, sort, filters.range.start, filters.range.end, filters.owners, debouncedCallId, phoneNumbers, types, debouncedCustomerPhone, reasons, statuses]);

  const queryIdentity = useMemo(() => JSON.stringify({ ...queryBase, limit: pageSize }), [queryBase, pageSize]);
  const currentPagination = pagination.identity === queryIdentity
    ? pagination
    : { identity: queryIdentity, cursor: undefined, history: [] as Array<string | undefined> };

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      setLoading(true);
      setListError(null);
      setNextCursor(undefined);
    });
    listDashboardCalls({ ...queryBase, limit: pageSize, cursor: currentPagination.cursor }, controller.signal)
      .then((result) => {
        // Concurrent deletion can invalidate the last cursor page. Walk back one page rather than
        // showing a blank page whose total count says data still exists.
        if (result.items.length === 0 && currentPagination.history.length > 0 && result.totalCount > 0) {
          const history = currentPagination.history.slice(0, -1);
          setPagination({ identity: queryIdentity, cursor: currentPagination.history.at(-1), history });
          return;
        }
        setRawRows(result.items);
        setNextCursor(result.nextCursor);
        setTotalCount(Number.isFinite(result.totalCount) ? result.totalCount : result.items.length);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setRawRows([]);
        setTotalCount(0);
        setListError(cause instanceof Error ? cause.message : "Unable to load Calls.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [queryBase, pageSize, currentPagination.cursor, currentPagination.history, currentPagination.history.length, queryIdentity, retryNonce]);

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
    if (!openCallId) {
      queueMicrotask(() => {
        setDetail(null);
        setDetailError(null);
      });
      return;
    }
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
            options={[]}
            selected={squads}
            onChange={setSquads}
            disabled
            disabledHint="Squad filtering will be enabled when Calls have real squad runtime ownership."
            footer="Squad runtime ownership is not implemented yet."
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
            onChange={setTypes}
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
          pageIndex: currentPagination.history.length,
          totalCount,
          hasNext: Boolean(nextCursor),
          canPrevious: currentPagination.history.length > 0,
          onNext: () => {
            if (!nextCursor) return;
            setPagination({
              identity: queryIdentity,
              cursor: nextCursor,
              history: [...currentPagination.history, currentPagination.cursor],
            });
          },
          onPrevious: () => {
            if (currentPagination.history.length === 0) return;
            const history = currentPagination.history.slice(0, -1);
            setPagination({
              identity: queryIdentity,
              cursor: currentPagination.history.at(-1),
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
