"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { listAssistants } from "@/lib/api/assistants";
import type { AcalysAssistant } from "@/types/acalys-assistant";
import {
  createSquad as createSquadRequest,
  deleteSquad as deleteSquadRequest,
  entryNameOf,
  fromMember,
  getSquad as getSquadRequest,
  listSquads,
  patchSquad,
  replaceComposition,
} from "@/lib/api/squads";
import { messageOf } from "@/lib/api/client";
import {
  DEFAULT_SQUAD_OVERRIDES,
  newHandoffTool,
  uniqueMemberName,
  type AcalysSquad,
  type SquadHandoffTool,
  type SquadMember,
  type SquadOverrides,
  type SquadVariable,
} from "@/types/acalys-squad";

export type SquadAssistantOption = { id: string; name: string };

/* ------------------------------------------------------------------ */
/* Server-backed store with an explicit save                           */
/*                                                                    */
/* Squads used to live in localStorage, so they never left the browser */
/* that made them. They are durable organization state now, loaded     */
/* from and written to the control plane.                             */
/*                                                                    */
/* Edits are held as a working copy rather than written per keystroke: */
/* the canvas mutates on every drag and every typed character, and a   */
/* request per change would both hammer the API and let two of them    */
/* land out of order. The editor already has a Save button and a dirty */
/* indicator, so the working copy is what those now mean.             */
/* ------------------------------------------------------------------ */

export type SquadsStore = {
  squads: AcalysSquad[];
  /** False until the first load resolves, so the empty state cannot flash. */
  hydrated: boolean;
  /** Set when a request fails, so the UI can say so instead of looking empty. */
  error: string | null;
  /** Squad ids with unsaved local edits. */
  dirtyIds: ReadonlySet<string>;
  saving: boolean;
  assistantOptions: SquadAssistantOption[];
  /**
   * The live saved Assistants. A member override renders against the Assistant's CURRENT
   * configuration, so the canvas resolves it on every render rather than copying values into
   * the Squad at add-time and freezing them.
   */
  assistants: AcalysAssistant[];
  reload: () => Promise<void>;
  createSquad: (name: string, firstMemberAssistantId: string) => Promise<AcalysSquad | null>;
  deleteSquad: (id: string) => Promise<void>;
  renameSquad: (id: string, name: string) => void;
  /**
   * Moves the entry point to another member.
   *
   * Named rather than positional. The entry member used to be `members[0]`, which made
   * reordering the canvas silently move where every call began -- the Squad still has an
   * explicit `entryMemberName`, and this is what sets it.
   */
  setEntryMember: (squadId: string, memberName: string) => void;
  addMember: (squadId: string, assistantId: string) => void;
  removeMember: (squadId: string, memberId: string) => void;
  updateMember: (squadId: string, memberId: string, updates: Partial<SquadMember>) => void;
  updateHandoffTool: (
    squadId: string,
    memberId: string,
    toolId: string,
    updates: Partial<SquadHandoffTool>,
  ) => void;
  removeHandoffTool: (squadId: string, memberId: string, toolId: string) => void;
  /**
   * Restores a whole Squad, for discarding unsaved edits.
   *
   * Every other mutator patches a field; discard has to put back the exact snapshot the user
   * last saved, so it replaces rather than patches.
   */
  replaceSquad: (squad: AcalysSquad) => void;
  updateOverrides: (squadId: string, updates: Partial<SquadOverrides>) => void;
  setVariables: (squadId: string, variables: SquadVariable[]) => void;
  /** Persists one Squad. Resolves false when the write failed. */
  saveSquad: (id: string) => Promise<boolean>;
};

function memberFrom(assistant: SquadAssistantOption, taken: string[], index: number): SquadMember {
  return {
    id: crypto.randomUUID(),
    assistantId: assistant.id,
    assistantName: assistant.name,
    // Handoffs address members by name and those names must be unique within the Squad, so
    // adding a second Assistant that happens to share a name resolves rather than colliding.
    memberName: uniqueMemberName(assistant.name, taken),
    description: "",
    overrides: {},
    handoffTools: [newHandoffTool()],
    // New members stack down and to the right of the entry node.
    position: { x: 240 + index * 420, y: 120 + index * 60 },
  };
}

export function useSquadsStore(): SquadsStore {
  const [squads, setSquads] = useState<AcalysSquad[]>([]);
  const [assistants, setAssistants] = useState<AcalysAssistant[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  /**
   * Read inside callbacks that must not re-create themselves when the list changes -- a
   * changing identity here would re-run the canvas effects that rebuild every node.
   */
  const assistantsRef = useRef<AcalysAssistant[]>([]);
  assistantsRef.current = assistants;

  const assistantName = useCallback(
    (id: string) => assistantsRef.current.find((assistant) => assistant.id === id)?.name,
    [],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        // Assistants first: a Squad member renders its Assistant's name, and resolving that
        // after the Squads arrive would flash the member name and then replace it.
        // The dashboard endpoint returns each configuration section as an open object; the
        // field names are the same ones the editor reads, so this narrows at the boundary
        // rather than restating the whole Assistant shape a second time.
        const list = (await listAssistants(signal)) as unknown as AcalysAssistant[];
        assistantsRef.current = list;
        setAssistants(list);
        setSquads(await listSquads(assistantName, signal));
        setError(null);
      } catch (cause) {
        // Decided from the signal this load owns, not from the shape of the rejection: a load
        // the store itself cancelled has not failed, and there is nobody left to tell. Asking
        // the error what it was named made that judgement depend on every layer in between
        // preserving the name, and one that wrapped it turned an ordinary remount into
        // "Could not save" over a page that had not been asked to save anything.
        if (signal?.aborted) return;
        setError(messageOf(cause));
      } finally {
        if (!signal?.aborted) setHydrated(true);
      }
    },
    [assistantName],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const reload = useCallback(async () => {
    await load();
  }, [load]);

  /** Applies `change` to one Squad's working copy and marks it unsaved. */
  const editSquad = useCallback((id: string, change: (squad: AcalysSquad) => AcalysSquad) => {
    setSquads((current) => current.map((squad) => (squad.id === id ? change(squad) : squad)));
    setDirtyIds((current) => (current.has(id) ? current : new Set(current).add(id)));
  }, []);

  const createSquad = useCallback(
    async (name: string, firstMemberAssistantId: string) => {
      const assistant = assistantsRef.current.find((a) => a.id === firstMemberAssistantId);
      if (!assistant) return null;

      const first = memberFrom({ id: assistant.id, name: assistant.name }, [], 0);
      setError(null);
      try {
        const created = await createSquadRequest(
          {
            // The dialog's name field is optional; the dashboard falls back rather than
            // rendering a nameless row.
            name: name.trim() || "New Squad",
            entryMemberName: first.memberName,
            members: [fromMember(first)],
          },
          assistantName,
        );
        // Adopt the server's identity rather than inventing one locally: a client-minted id
        // would diverge from the durable record the moment anything else read it.
        setSquads((current) => [...current, created]);
        setError(null);
        return created;
      } catch (cause) {
        setError(messageOf(cause));
        return null;
      }
    },
    [assistantName],
  );

  const deleteSquad = useCallback(async (id: string) => {
    const target = squadsRef.current.find((squad) => squad.id === id);
    setError(null);
    try {
      await deleteSquadRequest(id, target?.revision);
      setSquads((current) => current.filter((squad) => squad.id !== id));
      setDirtyIds((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setError(null);
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, []);

  const squadsRef = useRef<AcalysSquad[]>([]);
  squadsRef.current = squads;

  const renameSquad = useCallback(
    (id: string, name: string) => editSquad(id, (squad) => ({ ...squad, name })),
    [editSquad],
  );

  const setEntryMember = useCallback(
    (squadId: string, memberName: string) =>
      editSquad(squadId, (squad) =>
        // Guarded against a name no member holds: the server refuses a composition whose entry
        // is absent, and a silent no-op here is better than a save that fails later.
        squad.members.some((member) => member.memberName === memberName)
          ? { ...squad, entryMemberName: memberName }
          : squad,
      ),
    [editSquad],
  );

  const addMember = useCallback(
    (squadId: string, assistantId: string) => {
      const assistant = assistantsRef.current.find((a) => a.id === assistantId);
      if (!assistant) return;
      editSquad(squadId, (squad) => ({
        ...squad,
        members: [
          ...squad.members,
          memberFrom(
            { id: assistant.id, name: assistant.name },
            squad.members.map((member) => member.memberName),
            squad.members.length,
          ),
        ],
      }));
    },
    [editSquad],
  );

  const removeMember = useCallback(
    (squadId: string, memberId: string) =>
      editSquad(squadId, (squad) => {
        const members = squad.members.filter((member) => member.id !== memberId);
        const removed = squad.members.find((member) => member.id === memberId);
        return {
          ...squad,
          members: members.map((member) => ({
            ...member,
            handoffTools: member.handoffTools.map((tool) => ({
              ...tool,
              // A handoff to a member that no longer exists names nothing, and the server
              // refuses it -- so the wire is cut here rather than failing the next save.
              destinations: tool.destinations.filter(
                (destination) =>
                  destination.kind !== "member" ||
                  destination.toMemberName !== removed?.memberName,
              ),
            })),
          })),
        };
      }),
    [editSquad],
  );

  const updateMember = useCallback(
    (squadId: string, memberId: string, updates: Partial<SquadMember>) =>
      editSquad(squadId, (squad) => ({
        ...squad,
        members: squad.members.map((member) =>
          member.id === memberId ? { ...member, ...updates } : member,
        ),
      })),
    [editSquad],
  );

  const updateHandoffTool = useCallback(
    (squadId: string, memberId: string, toolId: string, updates: Partial<SquadHandoffTool>) =>
      editSquad(squadId, (squad) => ({
        ...squad,
        members: squad.members.map((member) =>
          member.id === memberId
            ? {
                ...member,
                handoffTools: member.handoffTools.map((tool) =>
                  tool.id === toolId ? { ...tool, ...updates } : tool,
                ),
              }
            : member,
        ),
      })),
    [editSquad],
  );

  const removeHandoffTool = useCallback(
    (squadId: string, memberId: string, toolId: string) =>
      editSquad(squadId, (squad) => ({
        ...squad,
        members: squad.members.map((member) =>
          member.id === memberId
            ? { ...member, handoffTools: member.handoffTools.filter((tool) => tool.id !== toolId) }
            : member,
        ),
      })),
    [editSquad],
  );

  /**
   * Discard: put back a snapshot wholesale and clear the unsaved marker, since the working
   * copy now matches what the server holds.
   */
  const replaceSquad = useCallback((squad: AcalysSquad) => {
    setSquads((current) => current.map((c) => (c.id === squad.id ? squad : c)));
    setDirtyIds((current) => {
      if (!current.has(squad.id)) return current;
      const next = new Set(current);
      next.delete(squad.id);
      return next;
    });
  }, []);

  const updateOverrides = useCallback(
    (squadId: string, updates: Partial<SquadOverrides>) =>
      editSquad(squadId, (squad) => ({
        ...squad,
        overrides: { ...squad.overrides, ...updates },
      })),
    [editSquad],
  );

  const setVariables = useCallback(
    (squadId: string, variables: SquadVariable[]) =>
      editSquad(squadId, (squad) => ({ ...squad, variables })),
    [editSquad],
  );

  /**
   * Persist one Squad.
   *
   * Two requests, composition last: the composition endpoint is what validates member names,
   * so sending it after the squad-level PATCH means the returned revision and entry member
   * already agree with the graph that was just stored.
   */
  const saveSquad = useCallback(
    async (id: string) => {
      const squad = squadsRef.current.find((candidate) => candidate.id === id);
      if (!squad) return false;

      setSaving(true);
      // Cleared as the attempt STARTS, not merely on success. The store is provider-scoped and
      // outlives navigation between the list and the canvas, so one failure left the banner up
      // over every later attempt -- reporting a request that was no longer the one in flight.
      setError(null);
      try {
        const entryMemberName = entryNameOf(squad);
        const patched = await patchSquad(
          id,
          { name: squad.name, overrides: squad.overrides, variables: squad.variables },
          assistantName,
          squad.revision,
        );
        const saved = await replaceComposition(
          { ...squad, entryMemberName, revision: patched.revision },
          assistantName,
        );
        setSquads((current) =>
          current.map((candidate) => (candidate.id === id ? saved : candidate)),
        );
        setDirtyIds((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
        setError(null);
        return true;
      } catch (cause) {
        // The working copy is deliberately left intact: discarding the user's unsaved graph
        // because a request failed is the one outcome worse than the failure.
        setError(messageOf(cause));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [assistantName],
  );

  const assistantOptions = useMemo<SquadAssistantOption[]>(
    () => assistants.map((assistant) => ({ id: assistant.id, name: assistant.name })),
    [assistants],
  );

  return {
    squads,
    hydrated,
    error,
    dirtyIds,
    saving,
    assistantOptions,
    assistants,
    reload,
    createSquad,
    deleteSquad,
    renameSquad,
    setEntryMember,
    addMember,
    removeMember,
    updateMember,
    updateHandoffTool,
    removeHandoffTool,
    replaceSquad,
    updateOverrides,
    setVariables,
    saveSquad,
  };
}

export const SquadsContext = createContext<SquadsStore | null>(null);

/** Reads the squad store shared by the list and the canvas routes. */
export function useSquads(): SquadsStore {
  const store = useContext(SquadsContext);
  if (!store) throw new Error("useSquads must be used inside <SquadsProvider>");
  return store;
}

/** Re-exported so callers that only need the default do not import the type module. */
export { DEFAULT_SQUAD_OVERRIDES, getSquadRequest };
