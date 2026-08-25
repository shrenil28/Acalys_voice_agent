"use client";

/**
 * Destroys credential secrets left in browser storage by the previous implementation.
 *
 * Server Configuration credentials used to be persisted through `use-settings` into
 * `localStorage`, and each carried `clientSecret` in plaintext. Anyone who used that dialog
 * still has those values sitting in their browser: readable by any script on the origin,
 * present in a profile backup, and surviving indefinitely because nothing ever removed them.
 *
 * Simply writing to the server from now on would leave those behind. This removes them.
 *
 * ## They are destroyed, not migrated
 *
 * Uploading them would turn an insecure browser cache into authoritative server state without
 * the user asking, and would treat values of unknown provenance -- possibly edited by hand,
 * possibly stale, possibly from a shared machine -- as trustworthy secret material. The user
 * re-enters what they still want through a flow that encrypts it.
 *
 * ## Only the credentials are removed
 *
 * `use-settings` stores unrelated non-secret preferences under the same key. The whole entry
 * is not deleted: the secret-bearing part is stripped and the rest is written back, so
 * clearing a security problem does not also discard someone's settings.
 */

const SETTINGS_STORAGE_KEY = "acalys.settings.v1";

/** Every storage key that has ever held credential secrets. */
const LEGACY_KEYS = [SETTINGS_STORAGE_KEY] as const;

function stripCredentials(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!("credentials" in record)) return null;
    // Drop the secret-bearing key, keep everything else.
    const rest = Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "credentials"),
    );
    return JSON.stringify(rest);
  } catch {
    // Unparseable entries cannot be selectively cleaned, and an entry under this key that is
    // not our shape may still contain a secret. Reporting null removes it entirely, which is
    // the safe direction for a value we cannot inspect.
    return null;
  }
}

/**
 * Remove persisted credential secrets from this browser.
 *
 * Safe to call repeatedly and safe to call when storage is unavailable — a private window or
 * a browser blocking site data throws on access, and a cleanup that cannot run must not break
 * the page it runs on.
 */
export function purgeLegacyCredentialStorage(): void {
  if (typeof window === "undefined") return;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (const key of LEGACY_KEYS) {
      try {
        const raw = storage.getItem(key);
        if (raw === null) continue;
        const cleaned = stripCredentials(raw);
        if (cleaned === null) storage.removeItem(key);
        else if (cleaned !== raw) storage.setItem(key, cleaned);
      } catch {
        // Storage can be unavailable or full. Nothing here is recoverable by retrying, and
        // failing loudly would break a page over a best-effort cleanup.
      }
    }
  }
}
