"use client";

/**
 * Settings store — organization, profile and members.
 *
 * Deliberately holds no credential: this persists to browser storage, and secret material
 * must never be written there. Credentials live server-side in use-credentials.ts.
 *
 * One store rather than four: the settings pages are edited together and share
 * a single "has this account been set up" lifecycle, so they persist under one
 * key with one seeded default.
 */

import { useCallback, useSyncExternalStore } from "react";

const STORAGE_KEY = "acalys.settings.v1";

export type OrgSettings = {
  name: string;
  email: string;
  orgId: string;
  walletId: string;
  /** "daily" | "weekly" — which cluster the org's API requests route to. */
  channel: string;
  concurrencyLimit: number;
  rateLimit: number;
  autoTranscriberFallback: boolean;
  serverUrl: string;
  /** Seconds, 1–300. */
  timeout: number;
  /** A credential id, or "none". */
  credentialId: string;
  headers: { id: string; key: string; value: string }[];
  staticIps: boolean;
};

export type Profile = { firstName: string; lastName: string; email: string };

export type Member = { id: string; email: string; name: string; role: string };

export type Invitation = { id: string; email: string; role: string };

/**
 * Credentials are NOT stored here.
 *
 * This store persists to `localStorage`, and the credential type it used to hold carried
 * `clientSecret` in plaintext. Server Configuration credentials now live in the encrypted
 * server-side store (`use-credentials.ts`); the type is gone rather than merely unused, so
 * the shape cannot be reintroduced by accident.
 */

import {
  persisted,
  persistedArray,
  persistedObject,
  sanitizeForStorage,
  sanitizeStoredEntry,
} from "@/lib/secret-safe-storage";

/**
 * Exactly what this store may put in browser storage.
 *
 * Declared rather than inferred, so a field added to `SettingsState` without being added here
 * is NOT persisted. That direction is deliberate: for storage that must never hold secrets,
 * an unforeseen field failing closed is the safe answer, and the alternative -- persisting
 * whatever happens to be on the object -- is exactly how credential material got here.
 */
const PERSISTABLE_SETTINGS = persistedObject({
  org: persistedObject({
    name: persisted,
    email: persisted,
    orgId: persisted,
    walletId: persisted,
    channel: persisted,
    concurrencyLimit: persisted,
    rateLimit: persisted,
    autoTranscriberFallback: persisted,
    serverUrl: persisted,
    timeout: persisted,
    // A reference to a credential held server-side, never a credential.
    credentialId: persisted,
    // Header VALUES are still scrubbed by name afterwards; being allowed to persist a header
    // is not the same as being allowed to persist what it carries.
    headers: persistedArray(persistedObject({ id: persisted, key: persisted, value: persisted })),
    staticIps: persisted,
  }),
  profile: persistedObject({ firstName: persisted, lastName: persisted, email: persisted }),
  members: persistedArray(
    persistedObject({ id: persisted, email: persisted, name: persisted, role: persisted }),
  ),
  invitations: persistedArray(
    persistedObject({ id: persisted, email: persisted, role: persisted, invitedAt: persisted }),
  ),
  hideChannelPrompt: persisted,
});

export type SettingsState = {
  org: OrgSettings;
  profile: Profile;
  members: Member[];
  invitations: Invitation[];
  /** Suppresses the channel-switch confirmation once dismissed. */
  hideChannelPrompt: boolean;
};

function defaults(): SettingsState {
  const email = "dhruvilrakeshbhai2007@gmail.com";
  return {
    org: {
      name: `${email}'s Org`,
      email,
      orgId: "55a12555-6ad4-4248-a09e-26d704396525",
      walletId: "b9a317ed-78f1-4885-ba24-6694ea7e14b2",
      channel: "daily",
      concurrencyLimit: 10,
      rateLimit: 200,
      autoTranscriberFallback: true,
      serverUrl: "",
      timeout: 20,
      credentialId: "none",
      headers: [],
      staticIps: false,
    },
    profile: { firstName: "Dhruvil", lastName: "Patel", email },
    members: [{ id: "owner", email, name: "Dhruvil Patel", role: "admin" }],
    invitations: [],
    hideChannelPrompt: false,
  };
}

let cache: SettingsState | null = null;
const listeners = new Set<() => void>();
const SERVER_SNAPSHOT = defaults();

/**
 * Remove secret residue before anything can read it.
 *
 * This runs inside the read path rather than in an effect somewhere, so an unsanitized value
 * is never returned to a caller at all. An effect runs after React has mounted and after this
 * store has already hydrated, by which point the plaintext has been reconstructed into memory
 * and into whatever read it during startup.
 *
 * It is also global for that reason: every consumer of settings comes through here, so the
 * cleanup no longer depends on the user happening to open the page that mounted it.
 */
function readSanitizedRaw(): string | null {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // Private windows and blocked site data throw on access. A cleanup that cannot run must
    // not break the page it runs on.
    return null;
  }
  if (raw === null) return null;

  const action = sanitizeStoredEntry(raw);
  try {
    if (action.kind === "remove") {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    if (action.kind === "rewrite") {
      window.localStorage.setItem(STORAGE_KEY, action.raw);
      return action.raw;
    }
  } catch {
    // Write-back can fail on a full or read-only store. The sanitized value is still what
    // gets returned, so nothing secret reaches application state either way.
    return action.kind === "rewrite" ? action.raw : null;
  }
  return raw;
}

function read(): SettingsState {
  if (cache) return cache;
  try {
    const raw = readSanitizedRaw();
    const stored = raw ? (JSON.parse(raw) as Partial<SettingsState>) : null;
    const base = defaults();
    cache = stored
      ? {
          ...base,
          ...stored,
          // Merge nested objects so a key added later still gets its default.
          org: { ...base.org, ...(stored.org ?? {}) },
          profile: { ...base.profile, ...(stored.profile ?? {}) },
        }
      : base;
  } catch {
    cache = defaults();
  }
  return cache;
}

function write(next: SettingsState) {
  cache = next;
  // Sanitized on the way out as well as on the way in. The guard is a policy about the
  // storage boundary, not a check for one field name, so a future shape that nests secret
  // material cannot reintroduce the defect by not looking like the old one.
  const { value, removed, undeclared } = sanitizeForStorage(next, PERSISTABLE_SETTINGS);
  if (undeclared.length > 0 && process.env.NODE_ENV !== "production") {
    // Loud rather than silent: a field that is not persisted because nobody declared it is a
    // bug in the declaration, and finding it in development is far better than finding it as
    // a setting that mysteriously does not survive a reload.
    console.error(
      `Settings fields not persisted because they are not declared persistable: ${undeclared.join(", ")}`,
    );
  }
  if (removed.length > 0 && process.env.NODE_ENV !== "production") {
    // Loud in development, because reaching here means a caller tried to persist secret
    // material and the only reason it did not is this guard.
    console.error(
      `Refusing to persist secret-bearing settings fields to browser storage: ${removed.join(", ")}`,
    );
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage can be full or blocked; the in-memory state still works.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const noopSubscribe = () => () => {};

export function useSettings() {
  const settings = useSyncExternalStore(subscribe, read, () => SERVER_SNAPSHOT);
  /** False until the client has read storage, so edits can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const patchOrg = useCallback((updates: Partial<OrgSettings>) => {
    const current = read();
    write({ ...current, org: { ...current.org, ...updates } });
  }, []);

  const patchProfile = useCallback((updates: Partial<Profile>) => {
    const current = read();
    write({ ...current, profile: { ...current.profile, ...updates } });
  }, []);

  const setHideChannelPrompt = useCallback((value: boolean) => {
    write({ ...read(), hideChannelPrompt: value });
  }, []);

  const invite = useCallback((email: string, role: string) => {
    const current = read();
    write({
      ...current,
      invitations: [...current.invitations, { id: crypto.randomUUID(), email, role }],
    });
  }, []);

  const revokeInvitation = useCallback((id: string) => {
    const current = read();
    write({ ...current, invitations: current.invitations.filter((i) => i.id !== id) });
  }, []);

  return {
    settings,
    hydrated,
    patchOrg,
    patchProfile,
    setHideChannelPrompt,
    invite,
    revokeInvitation,
  };
}
