"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { phoneNumbersApi } from "@/lib/api/phone-numbers";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import type { AcalysPhoneNumber, PhoneNumberImport } from "@/types/acalys-phone-number";

/** The containing view remounts when the authenticated organization changes. */
export function usePhoneNumbers() {
  const [numbers, setNumbers] = useState<AcalysPhoneNumber[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const alive = useRef(false);
  const busy = useRef(false);
  const mutationGeneration = useRef(0);
  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const generation = mutationGeneration.current;
    phoneNumbersApi.list(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      if (generation !== mutationGeneration.current) { reload(); return; }
      setNumbers(rows); setHydrated(true); setError(null);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setHydrated(true); setError(messageOf(cause));
    });
    return () => controller.abort();
  }, [reloadToken, reload]);

  const mutate = useCallback(async <T,>(operation: () => Promise<T>, apply: (value: T) => void): Promise<T> => {
    if (busy.current) throw new Error("Wait for the current phone number change to finish.");
    busy.current = true; mutationGeneration.current += 1; setWorking(true); setError(null);
    try {
      const value = await operation();
      if (alive.current) apply(value);
      return value;
    } catch (cause) {
      if (alive.current) {
        setError(messageOf(cause));
        if (cause instanceof AcalysApiError && cause.status === 412) reload();
      }
      throw cause;
    } finally {
      mutationGeneration.current += 1;
      busy.current = false;
      if (alive.current) setWorking(false);
    }
  }, [reload]);

  const createNumber = useCallback((draft: PhoneNumberImport, key: string) =>
    mutate(() => phoneNumbersApi.register(draft, key), (row) =>
      setNumbers((rows) => [row, ...rows.filter((item) => item.id !== row.id)])), [mutate]);

  const updateNumber = useCallback((number: AcalysPhoneNumber, patch: { label?: string; smsEnabled?: boolean }) =>
    mutate(() => phoneNumbersApi.update(number, patch), (row) =>
      setNumbers((rows) => rows.map((item) => item.id === row.id ? row : item))), [mutate]);

  const deleteNumber = useCallback((number: AcalysPhoneNumber) =>
    mutate(() => phoneNumbersApi.remove(number), () =>
      setNumbers((rows) => rows.filter((item) => item.id !== number.id))), [mutate]);

  return { numbers, hydrated, error, working, reload, createNumber, updateNumber, deleteNumber };
}
