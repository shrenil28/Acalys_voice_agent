import { api } from "./client";
import type { TelephonyProviderAccount, TelephonyProviderAccountHealth } from "@/types/telephony-provider-account";

const BASE = "/telephony/provider-accounts";

/** Credentials are sent once and never kept: the API replaces the whole document. */
export const providerAccountsApi = {
  list: (signal?: AbortSignal) => api.get<TelephonyProviderAccount[]>(BASE, { signal }),
  health: async (signal?: AbortSignal) =>
    (await api.get<{ items: TelephonyProviderAccountHealth[] }>(`${BASE}/health`, { signal })).items,
  create: (provider: string, name: string, credentials: Record<string, unknown>) =>
    api.post<TelephonyProviderAccount>(BASE, { provider, name, credentials }),
  verify: (id: string) => api.post<TelephonyProviderAccount>(`${BASE}/${encodeURIComponent(id)}/verify`),
  rotate: (id: string, provider: string, credentials: Record<string, unknown>) =>
    api.post<TelephonyProviderAccount>(`${BASE}/${encodeURIComponent(id)}/rotate`, { provider, credentials }),
  remove: (id: string) => api.delete(`${BASE}/${encodeURIComponent(id)}`),
};
