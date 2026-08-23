"use client";

/**
 * Settings store — organization, profile, members, and custom credentials.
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

export type CustomCredential = {
  id: string;
  authType: string;
  name: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
  encryption: boolean;
};

export type SettingsState = {
  org: OrgSettings;
  profile: Profile;
  members: Member[];
  invitations: Invitation[];
  credentials: CustomCredential[];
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
    credentials: [],
    hideChannelPrompt: false,
  };
}

let cache: SettingsState | null = null;
const listeners = new Set<() => void>();
const SERVER_SNAPSHOT = defaults();

function read(): SettingsState {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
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
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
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

  const addCredential = useCallback((credential: Omit<CustomCredential, "id">) => {
    const current = read();
    const saved = { ...credential, id: crypto.randomUUID() };
    write({ ...current, credentials: [...current.credentials, saved] });
    return saved;
  }, []);

  const deleteCredential = useCallback((id: string) => {
    const current = read();
    write({
      ...current,
      credentials: current.credentials.filter((c) => c.id !== id),
      org:
        current.org.credentialId === id
          ? { ...current.org, credentialId: "none" }
          : current.org,
    });
  }, []);

  return {
    settings,
    hydrated,
    patchOrg,
    patchProfile,
    setHideChannelPrompt,
    invite,
    revokeInvitation,
    addCredential,
    deleteCredential,
  };
}
