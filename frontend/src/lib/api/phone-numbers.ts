import { api } from "./client";
import type { AcalysPhoneNumber, PhoneNumberImport, PhoneNumberLifecycle, PhoneNumberPatch } from "@/types/acalys-phone-number";

export const phoneNumbersApi = {
  /** Every number not removed; or, with `lifecycles`, exactly the numbers in those states. */
  async list(signal?: AbortSignal, lifecycles?: readonly PhoneNumberLifecycle[]): Promise<AcalysPhoneNumber[]> {
    const filter = lifecycles?.length ? `&lifecycle=${encodeURIComponent(lifecycles.join(","))}` : "";
    const numbers: AcalysPhoneNumber[] = [];
    let after: string | null = null;
    const cursors = new Set<string>();
    const seen = new Set<string>();
    do {
      const page: { items: AcalysPhoneNumber[]; nextCursor: string | null } = await api.get(
        `/phone-numbers?limit=100${filter}${after ? `&after=${encodeURIComponent(after)}` : ""}`, { signal },
      );
      for (const row of page.items) {
        if (!seen.has(row.id)) { numbers.push(row); seen.add(row.id); }
      }
      if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error("Phone number pagination did not advance.");
      after = page.nextCursor;
      if (after) cursors.add(after);
    } while (after);
    return numbers;
  },
  register: (input: PhoneNumberImport, key: string) => api.postIdempotent<AcalysPhoneNumber>("/phone-numbers", input, key),
  update: (number: AcalysPhoneNumber, patch: PhoneNumberPatch) =>
    api.patch<AcalysPhoneNumber>(`/phone-numbers/${encodeURIComponent(number.id)}`, patch, `"${number.revision}"`),
  /** Accepted only for a `release_blocked` number. */
  retryRelease: (number: AcalysPhoneNumber) =>
    api.post<AcalysPhoneNumber>(`/phone-numbers/${encodeURIComponent(number.id)}/release-retry`),
  remove: (number: AcalysPhoneNumber) => api.delete(`/phone-numbers/${encodeURIComponent(number.id)}`, `"${number.revision}"`),
};
