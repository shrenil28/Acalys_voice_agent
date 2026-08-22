"use client";

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { INITIAL_ASSISTANTS } from "@/features/assistants/use-assistants";
import {
  DEFAULT_SQUAD_OVERRIDES,
  type SquadMember,
  type SquadOverrides,
  type SquadVariable,
  type AcalysSquad,
} from "@/types/acalys-squad";

export type SquadAssistantOption = { id: string; name: string };

const STORAGE_KEY = "acalys.squads.v1";

/* ------------------------------------------------------------------ */
/* localStorage-backed store                                           */
/*                                                                     */
/* Squads outlive a single component (the list and the canvas are      */
/* separate routes) and outlive a reload, so they live in an external  */
/* store that React subscribes to rather than in component state.      */
/* ------------------------------------------------------------------ */

const EMPTY: AcalysSquad[] = [];
let cache: AcalysSquad[] | null = null;
const listeners = new Set<() => void>();

function readSquads(): AcalysSquad[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as AcalysSquad[]) : EMPTY;
  } catch {
    // A corrupt or unreadable entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function writeSquads(next: AcalysSquad[]) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Quota or private-mode failures shouldn't break the editor.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The server has no storage, so it always renders the empty list. */
function serverSnapshot() {
  return EMPTY;
}

/* The store never changes identity for the hydration probe below. */
const noopSubscribe = () => () => {};
const onClient = () => true;
const onServer = () => false;

/** The default handoff tool every new member is created with. */
function makeMember(assistantId: string, assistantName: string, index: number): SquadMember {
  return {
    id: crypto.randomUUID(),
    assistantId,
    assistantName,
    description: "",
    handoffTools: [{ id: crypto.randomUUID(), name: "handoff_to_assistant", destinations: [] }],
    // New members stack down and to the right of the entry node.
    position: { x: 240 + index * 420, y: 120 + index * 60 },
  };
}

export type SquadsStore = {
  squads: AcalysSquad[];
  /** False until the browser has mounted, so the empty state can't flash. */
  hydrated: boolean;
  assistantOptions: SquadAssistantOption[];
  createSquad: (name: string, firstMemberAssistantId: string) => AcalysSquad | null;
  deleteSquad: (id: string) => void;
  renameSquad: (id: string, name: string) => void;
  addMember: (squadId: string, assistantId: string) => void;
  removeMember: (squadId: string, memberId: string) => void;
  updateMember: (squadId: string, memberId: string, updates: Partial<SquadMember>) => void;
  updateOverrides: (squadId: string, updates: Partial<SquadOverrides>) => void;
  setVariables: (squadId: string, variables: SquadVariable[]) => void;
};

export function useSquadsStore(): SquadsStore {
  const squads = useSyncExternalStore(subscribe, readSquads, serverSnapshot);
  // False through SSR and the hydration pass, true from the first client render.
  const hydrated = useSyncExternalStore(noopSubscribe, onClient, onServer);

  const assistantOptions = useMemo<SquadAssistantOption[]>(
    () => INITIAL_ASSISTANTS.map((a) => ({ id: a.id, name: a.name })),
    [],
  );

  /** Applies `change` to one squad and stamps its updatedAt. */
  const editSquad = useCallback((id: string, change: (squad: AcalysSquad) => AcalysSquad) => {
    writeSquads(
      readSquads().map((s) =>
        s.id === id ? { ...change(s), updatedAt: new Date().toISOString() } : s,
      ),
    );
  }, []);

  const createSquad = useCallback((name: string, firstMemberAssistantId: string) => {
    const assistant = INITIAL_ASSISTANTS.find((a) => a.id === firstMemberAssistantId);
    if (!assistant) return null;

    const now = new Date().toISOString();
    const squad: AcalysSquad = {
      id: crypto.randomUUID(),
      // The name field is optional in the dialog; the dashboard falls back to
      // "New Squad" rather than rendering a nameless row.
      name: name.trim() || "New Squad",
      members: [makeMember(assistant.id, assistant.name, 0)],
      overrides: DEFAULT_SQUAD_OVERRIDES,
      variables: [],
      createdAt: now,
      updatedAt: now,
    };

    writeSquads([...readSquads(), squad]);
    return squad;
  }, []);

  const deleteSquad = useCallback((id: string) => {
    writeSquads(readSquads().filter((s) => s.id !== id));
  }, []);

  const renameSquad = useCallback(
    (id: string, name: string) => editSquad(id, (s) => ({ ...s, name })),
    [editSquad],
  );

  const addMember = useCallback(
    (squadId: string, assistantId: string) => {
      const assistant = INITIAL_ASSISTANTS.find((a) => a.id === assistantId);
      if (!assistant) return;
      editSquad(squadId, (s) => ({
        ...s,
        members: [...s.members, makeMember(assistant.id, assistant.name, s.members.length)],
      }));
    },
    [editSquad],
  );

  const removeMember = useCallback(
    (squadId: string, memberId: string) =>
      editSquad(squadId, (s) => ({ ...s, members: s.members.filter((m) => m.id !== memberId) })),
    [editSquad],
  );

  const updateMember = useCallback(
    (squadId: string, memberId: string, updates: Partial<SquadMember>) =>
      editSquad(squadId, (s) => ({
        ...s,
        members: s.members.map((m) => (m.id === memberId ? { ...m, ...updates } : m)),
      })),
    [editSquad],
  );

  const updateOverrides = useCallback(
    (squadId: string, updates: Partial<SquadOverrides>) =>
      editSquad(squadId, (s) => ({ ...s, overrides: { ...s.overrides, ...updates } })),
    [editSquad],
  );

  const setVariables = useCallback(
    (squadId: string, variables: SquadVariable[]) =>
      editSquad(squadId, (s) => ({ ...s, variables })),
    [editSquad],
  );

  return {
    squads,
    hydrated,
    assistantOptions,
    createSquad,
    deleteSquad,
    renameSquad,
    addMember,
    removeMember,
    updateMember,
    updateOverrides,
    setVariables,
  };
}

export const SquadsContext = createContext<SquadsStore | null>(null);

/** Reads the squad store shared by the list and the canvas routes. */
export function useSquads(): SquadsStore {
  const store = useContext(SquadsContext);
  if (!store) throw new Error("useSquads must be used inside <SquadsProvider>");
  return store;
}
