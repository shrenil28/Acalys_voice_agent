"use client";

import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { createInitialTools } from "@/features/tools/tools-data";
import {
  DEFAULT_DTMF,
  DEFAULT_FUNCTION,
  DEFAULT_INTEGRATION,
  DEFAULT_HANDOFF,
  DEFAULT_QUERY,
  EMPTY_SCHEMA,
  DEFAULT_SIP_REQUEST,
  DEFAULT_SMS,
  DEFAULT_VOICEMAIL,
  createMessage,
  type AcalysTool,
  type MessageTrigger,
  type ToolMessage,
} from "@/types/acalys-tool";

const STORAGE_KEY = "acalys.tools.v1";

/* Tools are shared by the list route and the /tools/<id> detail route, and
 * survive reloads, so they live in an external store rather than component
 * state — same shape as the squads store. */

let cache: AcalysTool[] | null = null;
const listeners = new Set<() => void>();
const EMPTY: AcalysTool[] = [];

const TRIGGERS: MessageTrigger[] = [
  "request-start",
  "request-complete",
  "request-failed",
  "request-response-delayed",
];

/**
 * Tools saved before a field existed come back missing it, so every stored
 * tool is filled out against the current shape on read rather than trusting
 * whatever JSON happens to be in storage.
 */
function normalizeTool(raw: Partial<AcalysTool>): AcalysTool {
  const messages = (raw.messages ?? []).map((m: Partial<ToolMessage>) => ({
    ...createMessage(
      TRIGGERS.includes(m.trigger as MessageTrigger)
        ? (m.trigger as MessageTrigger)
        : "request-start",
    ),
    ...m,
    id: m.id ?? crypto.randomUUID(),
  }));

  return {
    id: raw.id ?? crypto.randomUUID(),
    name: raw.name ?? "untitled_tool",
    apiType: raw.apiType ?? "function",
    version: raw.version ?? "v1",
    draft: raw.draft ?? false,
    description: raw.description ?? "",
    destinations: raw.destinations ?? [],
    voicemail: { ...DEFAULT_VOICEMAIL, ...raw.voicemail },
    dtmf: { ...DEFAULT_DTMF, ...raw.dtmf },
    sms: { ...DEFAULT_SMS, ...raw.sms },
    sip: { ...DEFAULT_SIP_REQUEST, ...raw.sip },
    handoff: { ...DEFAULT_HANDOFF, ...raw.handoff },
    query: { ...DEFAULT_QUERY, ...raw.query },
    fn: { ...DEFAULT_FUNCTION, ...raw.fn },
    integration: { ...DEFAULT_INTEGRATION, ...raw.integration },
    async: raw.async ?? false,
    strict: raw.strict ?? false,
    parameters: raw.parameters ?? EMPTY_SCHEMA,
    messages: messages.length > 0 ? messages : [createMessage("request-start")],
    createdAt: raw.createdAt ?? new Date().toISOString(),
  };
}

function readTools(): AcalysTool[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw
      ? (JSON.parse(raw) as Partial<AcalysTool>[]).map(normalizeTool)
      : createInitialTools();
  } catch {
    cache = createInitialTools();
  }
  return cache;
}

function writeTools(next: AcalysTool[]) {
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

function serverSnapshot() {
  return EMPTY;
}

const noopSubscribe = () => () => {};
const onClient = () => true;
const onServer = () => false;

export type ToolsStore = {
  tools: AcalysTool[];
  hydrated: boolean;
  createTool: (name: string, apiType: string) => AcalysTool;
  updateTool: (id: string, updates: Partial<AcalysTool>) => void;
  deleteTool: (id: string) => void;
  publishTool: (id: string) => void;
};

export function useToolsStore(): ToolsStore {
  const tools = useSyncExternalStore(subscribe, readTools, serverSnapshot);
  const hydrated = useSyncExternalStore(noopSubscribe, onClient, onServer);

  const createTool = useCallback((name: string, apiType: string) => {
    const tool: AcalysTool = {
      id: crypto.randomUUID(),
      name,
      apiType,
      version: "v1",
      draft: false,
      description: "",
      destinations: [],
      async: false,
      strict: false,
      parameters: EMPTY_SCHEMA,
      voicemail: DEFAULT_VOICEMAIL,
      dtmf: DEFAULT_DTMF,
      sms: DEFAULT_SMS,
      sip: DEFAULT_SIP_REQUEST,
      handoff: DEFAULT_HANDOFF,
      query: DEFAULT_QUERY,
      fn: DEFAULT_FUNCTION,
      integration: DEFAULT_INTEGRATION,
      messages: [createMessage("request-start")],
      createdAt: new Date().toISOString(),
    };
    // New tools land at the top of the list.
    writeTools([tool, ...readTools()]);
    return tool;
  }, []);

  const updateTool = useCallback((id: string, updates: Partial<AcalysTool>) => {
    writeTools(
      // Any edit puts the tool back into draft until it's published again.
      readTools().map((t) => (t.id === id ? { ...t, ...updates, draft: true } : t)),
    );
  }, []);

  const deleteTool = useCallback((id: string) => {
    writeTools(readTools().filter((t) => t.id !== id));
  }, []);

  const publishTool = useCallback((id: string) => {
    writeTools(readTools().map((t) => (t.id === id ? { ...t, draft: false } : t)));
  }, []);

  return { tools, hydrated, createTool, updateTool, deleteTool, publishTool };
}

export const ToolsContext = createContext<ToolsStore | null>(null);

export function useTools(): ToolsStore {
  const store = useContext(ToolsContext);
  if (!store) throw new Error("useTools must be used inside <ToolsProvider>");
  return store;
}
