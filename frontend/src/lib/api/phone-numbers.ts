import { api } from "./client";
import type { AcalysPhoneNumber, PhoneNumberImport } from "@/types/acalys-phone-number";

export const phoneNumbersApi = {
  async list(signal?: AbortSignal): Promise<AcalysPhoneNumber[]> {
    const numbers: AcalysPhoneNumber[] = [];
    let after: string | null = null;
    const cursors = new Set<string>();
    const seen = new Set<string>();
    do {
      const page: { items: AcalysPhoneNumber[]; nextCursor: string | null } = await api.get(
        `/phone-numbers?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { signal },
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
  update: (number: AcalysPhoneNumber, patch: { label?: string; smsEnabled?: boolean }) =>
    api.patch<AcalysPhoneNumber>(`/phone-numbers/${encodeURIComponent(number.id)}`, patch, `"${number.revision}"`),
  remove: (number: AcalysPhoneNumber) => api.delete(`/phone-numbers/${encodeURIComponent(number.id)}`, `"${number.revision}"`),
};
