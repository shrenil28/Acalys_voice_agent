"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { providerAccountsApi } from "@/lib/api/telephony-provider-accounts";
import { messageOf } from "@/lib/api/client";
import type { TelephonyProviderAccount, TelephonyProviderAccountHealth } from "@/types/telephony-provider-account";

/** The organization's carrier accounts and their health. The containing view remounts per organization. */
export function useProviderAccounts() {
  const [accounts, setAccounts] = useState<TelephonyProviderAccount[]>([]);
  const [health, setHealth] = useState<TelephonyProviderAccountHealth[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const alive = useRef(false);
  const busy = useRef(false);
  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([providerAccountsApi.list(controller.signal), providerAccountsApi.health(controller.signal)])
      .then(([rows, healthRows]) => {
        if (controller.signal.aborted) return;
        setAccounts(rows); setHealth(healthRows); setHydrated(true); setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setHydrated(true); setError(messageOf(cause));
      });
    return () => controller.abort();
  }, [reloadToken]);

  /** One change at a time; afterwards the health is read again, since a change moves it. */
  const act = useCallback(async (id: string, operation: () => Promise<unknown>, apply: () => void): Promise<void> => {
    if (busy.current) throw new Error("Wait for the current change to finish.");
    busy.current = true; setWorkingId(id); setError(null);
    try {
      await operation();
      if (alive.current) { apply(); reload(); }
    } catch (cause) {
      if (alive.current) setError(messageOf(cause));
      throw cause;
    } finally {
      busy.current = false;
      if (alive.current) setWorkingId(null);
    }
  }, [reload]);

  /** Only a carrier-checked account is stored, so a rejection changes nothing here. */
  const createAccount = useCallback((provider: string, name: string, credentials: Record<string, unknown>) =>
    act("new", async () => {
      await providerAccountsApi.create(provider, name, credentials);
    }, () => undefined), [act]);

  const verify = useCallback((account: TelephonyProviderAccount) =>
    act(account.id, async () => {
      const updated = await providerAccountsApi.verify(account.id);
      if (alive.current) setAccounts((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
    }, () => undefined), [act]);

  const replaceCredentials = useCallback((account: TelephonyProviderAccount, credentials: Record<string, unknown>) =>
    act(account.id, async () => {
      const updated = await providerAccountsApi.rotate(account.id, account.provider, credentials);
      if (alive.current) setAccounts((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
    }, () => undefined), [act]);

  const remove = useCallback((account: TelephonyProviderAccount) =>
    act(account.id, () => providerAccountsApi.remove(account.id),
      () => setAccounts((rows) => rows.filter((row) => row.id !== account.id))), [act]);

  return { accounts, health, hydrated, error, workingId, reload, createAccount, verify, replaceCredentials, remove };
}
