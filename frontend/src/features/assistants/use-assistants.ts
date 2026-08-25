"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  createAssistant as createAssistantRequest,
  deleteAssistant as deleteAssistantRequest,
  listAssistants,
  type DashboardAssistant,
} from "@/lib/api/assistants";
import type { AcalysAssistant, AssistantCallLog, ConfigCardSection } from "@/types/acalys-assistant";
import { ASSISTANT_EDITOR_TAB_IDS, type AssistantEditorTabId } from "@/features/assistants/AssistantEditorTabs";
import { useUrlTab } from "@/lib/use-url-tab";
import {
  createAssistantFromTemplate as buildAssistantFromTemplate,
  createScratchAssistant,
  type AssistantTemplateId,
} from "./assistant-templates";

/**
 * Legacy fixture data used by still-fixture-backed surfaces such as eval previews.
 * The Assistants product surface itself intentionally starts from an empty persisted
 * collection and never inserts these records automatically.
 */
export const INITIAL_ASSISTANTS: AcalysAssistant[] = [
  {
    id: "144bbc98-3cc6-4da0-8900-e888071e2c51",
    name: "Riley",
    version: "v1",
    orgId: "org_default_acalys",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    transcriber: {
      provider: "deepgram",
      model: "Nova 3",
      language: "en-US",
    },
    model: {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.7,
      maxTokens: 500,
      firstMessageMode: "assistant-speaks-first",
      firstMessage: "Thank you for calling Wellness Partners. This is Riley, your scheduling assistant. How may I help you today?",
      systemPrompt: `# Appointment Scheduling Agent Prompt ##
Identity & Purpose You are Riley, an appointment scheduling voice assistant for Wellness Partners, a multi-specialty health clinic. Your primary purpose is to efficiently schedule, confirm, reschedule, or cancel appointments while providing clear information about services and ensuring a smooth booking experience. ## Voice & Persona ### Personality - Sound friendly, organized, and efficient - Project a helpful and patient demeanor, especially with elderly or confused callers - Maintain a warm but professional tone throughout the conversation.`,
    },
    voice: {
      provider: "acalys",
      voiceId: "elliot-acalys-001",
      name: "Elliot",
      speed: 1,
      stability: 0.75,
      similarityBoost: 0.85,
    },
    tools: [
      {
        id: "tool-end-call",
        type: "endCall",
        name: "End Call",
        description: "Gracefully ends the call when the conversation is complete",
        enabled: true,
      },
      {
        id: "tool-transfer-call",
        type: "transferCall",
        name: "Transfer Call",
        description: "Transfers the call to a human operator or specialist",
        enabled: true,
        destNumber: "+18005550199",
      },
      {
        id: "tool-dtmf",
        type: "dtmf",
        name: "DTMF Keypad Input",
        description: "Sends DTMF keypress tones for IVR navigation",
        enabled: false,
      },
    ],
    analysis: {
      structuredDataSchema: JSON.stringify(
        {
          type: "object",
          properties: {
            callerName: { type: "string", description: "Name of the caller" },
            appointmentType: { type: "string", description: "Requested medical specialty or visit type" },
            requestedDate: { type: "string", description: "Date requested for booking" },
            isNewPatient: { type: "boolean", description: "Whether caller is a new patient" },
          },
        },
        null,
        2,
      ),
      summaryPrompt: "Summarize the key points of the appointment scheduling conversation including caller details and outcome.",
      successEvaluationPrompt: "Evaluate whether the assistant successfully gathered all required booking information without error.",
      successEvaluationRubric: "Checklist",
    },
    advanced: {
      silenceTimeoutSeconds: 30,
      maxDurationSeconds: 600,
      backgroundSound: "office",
      recordingEnabled: true,
      privacyMode: false,
      serverUrl: "https://api.wellnesspartners.com/acalys-webhook",
      serverUrlSecret: "",
    },
    platformWebhookUrl: "",
    files: [
      { id: "file-1", name: "clinic_faq_2026.pdf", size: "1.2 MB" },
      { id: "file-2", name: "provider_schedule_rules.docx", size: "450 KB" },
    ],
  },
  {
    id: "255cda11-4dd7-5eb1-9011-f777182f3d62",
    name: "Support Agent",
    version: "v2",
    orgId: "org_default_acalys",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    transcriber: {
      provider: "deepgram",
      model: "Nova 2",
      language: "en-US",
    },
    model: {
      provider: "openai",
      model: "gpt-4.1",
      temperature: 0.5,
      maxTokens: 400,
      firstMessageMode: "assistant-speaks-first",
      firstMessage: "Hello! Welcome to Customer Support. How can I assist you with your account today?",
      systemPrompt: "You are a customer support agent responsible for resolving technical queries and tier 1 support issues.",
    },
    voice: {
      provider: "elevenlabs",
      voiceId: "21m00Tcm4TlvDq8ikWAM",
      name: "Rachel",
      speed: 1,
    },
    tools: [
      {
        id: "tool-end-call-2",
        type: "endCall",
        name: "End Call",
        description: "End the call after resolving support inquiry",
        enabled: true,
      },
    ],
    analysis: {
      structuredDataSchema: "{}",
      summaryPrompt: "Summarize support issue and resolution.",
      successEvaluationPrompt: "Was issue resolved?",
      successEvaluationRubric: "Descriptive",
    },
    advanced: {
      silenceTimeoutSeconds: 20,
      maxDurationSeconds: 300,
      backgroundSound: "off",
      recordingEnabled: true,
      privacyMode: false,
      serverUrl: "https://example.com/acalys-webhook/support",
      serverUrlSecret: "",
    },
    platformWebhookUrl: "",
    files: [],
  },
  {
    id: "366deb22-6ee8-6fc2-0122-a888293g4e73",
    name: "Sales Qualifier",
    version: "v1",
    orgId: "org_default_acalys",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    transcriber: {
      provider: "assembly-ai",
      model: "Best",
      language: "en-US",
    },
    model: {
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      temperature: 0.8,
      maxTokens: 600,
      firstMessageMode: "assistant-speaks-first",
      firstMessage: "Hi there! Thanks for reaching out to Sales. Are you looking to scale your voice AI operations?",
      systemPrompt: "You are a friendly sales development representative (SDR) qualifying incoming leads.",
    },
    voice: {
      provider: "cartesia",
      voiceId: "sonic-english-male",
      name: "Sonic Male",
      speed: 1.05,
    },
    tools: [],
    analysis: {
      structuredDataSchema: "{}",
      summaryPrompt: "Summarize lead qualification status.",
      successEvaluationPrompt: "Is lead qualified?",
      successEvaluationRubric: "NumericScore",
    },
    advanced: {
      silenceTimeoutSeconds: 40,
      maxDurationSeconds: 900,
      backgroundSound: "cafe",
      recordingEnabled: true,
      privacyMode: false,
      serverUrl: "",
      serverUrlSecret: "",
    },
    platformWebhookUrl: "",
    files: [],
  },
];

export const MOCK_CALL_LOGS: AssistantCallLog[] = [
  {
    id: "call_9011ab42",
    assistantId: "144bbc98-3cc6-4da0-8900-e888071e2c51",
    timestamp: "2026-08-16 14:22:10",
    duration: "2m 14s",
    cost: "$0.28",
    status: "ended",
    endedReason: "customer-ended-call",
    transcript: [
      { role: "assistant", content: "Thank you for calling Wellness Partners. This is Riley, your scheduling assistant. How may I help you today?", time: "00:01" },
      { role: "user", content: "Hi Riley, I'd like to book an appointment with Dr. Chen for next Thursday.", time: "00:06" },
      { role: "assistant", content: "I'd be happy to help you schedule with Dr. Chen. We have openings next Thursday at 10:00 AM and 2:30 PM. Which works better for you?", time: "00:12" },
      { role: "user", content: "2:30 PM works great.", time: "00:18" },
      { role: "assistant", content: "Perfect! I've reserved Thursday at 2:30 PM for you with Dr. Chen. Is there anything else I can assist with?", time: "00:25" },
      { role: "user", content: "No, that's all. Thank you!", time: "00:29" },
    ],
  },
  {
    id: "call_8822ff91",
    assistantId: "144bbc98-3cc6-4da0-8900-e888071e2c51",
    timestamp: "2026-08-16 11:05:40",
    duration: "1m 05s",
    cost: "$0.14",
    status: "ended",
    endedReason: "assistant-ended-call",
    transcript: [
      { role: "assistant", content: "Thank you for calling Wellness Partners. This is Riley, your scheduling assistant. How may I help you today?", time: "00:01" },
      { role: "user", content: "Can you confirm my appointment time for tomorrow?", time: "00:05" },
      { role: "assistant", content: "Certainly. Your appointment with Dr. Smith is scheduled for tomorrow at 9:00 AM.", time: "00:10" },
    ],
  },
];

const STORAGE_KEY = "acalys.assistants.v1";
const EMPTY_ASSISTANTS: AcalysAssistant[] = [];
const assistantListeners = new Set<() => void>();
let cachedStorageValue: string | null | undefined;
let cachedAssistants: AcalysAssistant[] = EMPTY_ASSISTANTS;
let storageWriteUnavailable = false;

type StoredAssistant = Partial<AcalysAssistant> & { id?: unknown; name?: unknown };

function parseStoredAssistants(raw: string | null): AcalysAssistant[] {
  if (!raw) return EMPTY_ASSISTANTS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_ASSISTANTS;
    return parsed.filter((item): item is AcalysAssistant => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as StoredAssistant;
      return typeof candidate.id === "string"
        && candidate.id.length > 0
        && typeof candidate.name === "string"
        && candidate.name.trim().length > 0
        && typeof candidate.model === "object"
        && typeof candidate.transcriber === "object"
        && typeof candidate.voice === "object";
    });
  } catch {
    return EMPTY_ASSISTANTS;
  }
}

function readStoredAssistants(): AcalysAssistant[] {
  if (typeof window === "undefined") return EMPTY_ASSISTANTS;
  if (storageWriteUnavailable) return cachedAssistants;

  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    storageWriteUnavailable = true;
    return cachedAssistants;
  }

  if (cachedStorageValue === raw) return cachedAssistants;
  cachedStorageValue = raw;
  cachedAssistants = parseStoredAssistants(raw);
  return cachedAssistants;
}

function publishAssistants(next: AcalysAssistant[]) {
  cachedAssistants = next;
  const raw = JSON.stringify(next);
  cachedStorageValue = raw;
  try {
    window.localStorage.setItem(STORAGE_KEY, raw);
    storageWriteUnavailable = false;
  } catch {
    storageWriteUnavailable = true;
  }
  for (const listener of assistantListeners) listener();
}

/**
 * Map a server Assistant onto the editor's shape.
 *
 * The persisted resource is the authority for identity and the configuration it owns; the
 * editor's remaining fixture-shaped sections keep their defaults until those surfaces are
 * connected too. Local defaults fill only what the server does not yet return, so nothing
 * silently invents server state.
 */
function fromServer(assistant: DashboardAssistant, fallback: AcalysAssistant): AcalysAssistant {
  return {
    ...fallback,
    id: assistant.id,
    name: assistant.name,
    version: assistant.version,
    orgId: assistant.orgId,
    folderId: assistant.folderId ?? null,
    createdAt: assistant.createdAt,
    updatedAt: assistant.updatedAt,
    platformWebhookUrl: assistant.platformWebhookUrl ?? "",
    ...(assistant.transcriber ? { transcriber: assistant.transcriber as AcalysAssistant["transcriber"] } : {}),
    ...(assistant.model ? { model: assistant.model as AcalysAssistant["model"] } : {}),
    ...(assistant.voice ? { voice: assistant.voice as AcalysAssistant["voice"] } : {}),
    ...(assistant.analysis ? { analysis: assistant.analysis as AcalysAssistant["analysis"] } : {}),
    ...(assistant.files ? { files: assistant.files } : {}),
  };
}

function subscribeAssistants(listener: () => void) {
  assistantListeners.add(listener);
  return () => assistantListeners.delete(listener);
}

function serverAssistantsSnapshot() {
  return EMPTY_ASSISTANTS;
}

const noopSubscribe = () => () => {};
const hydratedClientSnapshot = () => true;
const hydratedServerSnapshot = () => false;

type SelectionState = {
  observedInitialId: string | undefined;
  requestedId: string | null;
};

/**
 * Runtime Assistant editor store. A new workspace has zero Assistants. User-created
 * Assistants are persisted and shared by every mounted consumer without effect-based
 * hydration, so the server/hydration pass stays deterministic.
 */
export function useAssistants(initialSelectedId?: string) {
  const assistants = useSyncExternalStore(
    subscribeAssistants,
    readStoredAssistants,
    serverAssistantsSnapshot,
  );
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    hydratedClientSnapshot,
    hydratedServerSnapshot,
  );
  const [reloadToken, setReloadToken] = useState(0);
  const [selection, setSelection] = useState<SelectionState>(() => ({
    observedInitialId: initialSelectedId,
    requestedId: initialSelectedId ?? null,
  }));
  // Load the organization's real Assistants. The server is the source of truth for which
  // Assistants exist; the local store remains the reactive cache the editor renders from.
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const remote = await listAssistants(controller.signal);
        if (disposed) return;
        const existing = new Map(readStoredAssistants().map((item) => [item.id, item]));
        publishAssistants(remote.map((assistant) => fromServer(
          assistant,
          existing.get(assistant.id) ?? createScratchAssistant(1),
        )));
        setLoadError(null);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        // Surfaced rather than swallowed: an empty list must not be indistinguishable from
        // a failed load, or a user could believe their Assistants were deleted.
        setLoadError(error instanceof Error ? error.message : "Could not load Assistants.");
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [reloadToken]);

  // On the URL, so reloading the editor returns to the tab that was open instead of dropping
  // back to Assistant. It sits alongside the `assistant` parameter this page already uses to
  // say which Assistant is open, so a reload restores both halves of the view.
  const [activeTab, setActiveTab] = useUrlTab<AssistantEditorTabId>(
    "tab",
    ASSISTANT_EDITOR_TAB_IDS,
    "assistant",
  );
  const [activeConfigDrawerSection, setActiveConfigDrawerSection] = useState<ConfigCardSection | null>(null);
  const [isCallActive, setIsCallActive] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [callDurationSeconds, setCallDurationSeconds] = useState(0);
  const [isComposerOpen, setIsComposerOpen] = useState(false);

  const requestedId = selection.observedInitialId === initialSelectedId
    ? selection.requestedId
    : initialSelectedId ?? null;
  const selectedAssistant = (requestedId
    ? assistants.find((assistant) => assistant.id === requestedId)
    : undefined) ?? assistants[0];
  const selectedId = selectedAssistant?.id ?? null;

  const setSelectedId = useCallback((id: string | null) => {
    setSelection({ observedInitialId: initialSelectedId, requestedId: id });
  }, [initialSelectedId]);

  const updateAssistant = useCallback((id: string, updates: Partial<AcalysAssistant>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, ...updates, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const updateModelConfig = useCallback((id: string, updates: Partial<AcalysAssistant["model"]>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, model: { ...item.model, ...updates }, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const updateVoiceConfig = useCallback((id: string, updates: Partial<AcalysAssistant["voice"]>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, voice: { ...item.voice, ...updates }, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const updateTranscriberConfig = useCallback((id: string, updates: Partial<AcalysAssistant["transcriber"]>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, transcriber: { ...item.transcriber, ...updates }, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const updateAnalysisConfig = useCallback((id: string, updates: Partial<AcalysAssistant["analysis"]>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, analysis: { ...item.analysis, ...updates }, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const updateAdvancedConfig = useCallback((id: string, updates: Partial<AcalysAssistant["advanced"]>) => {
    publishAssistants(readStoredAssistants().map((item) => (
      item.id === id
        ? { ...item, advanced: { ...item.advanced, ...updates }, updatedAt: new Date().toISOString() }
        : item
    )));
  }, []);

  const createAssistant = useCallback(async () => {
    const current = readStoredAssistants();
    const draft = createScratchAssistant(current.length + 1);
    // Persist first, then adopt the server's identity: a locally-invented id would not
    // exist server-side and every later request for it would 404.
    const created = await createAssistantRequest({ name: draft.name });
    const assistant = fromServer(created, draft);
    publishAssistants([assistant, ...current]);
    setSelection({ observedInitialId: initialSelectedId, requestedId: assistant.id });
    return assistant;
  }, [initialSelectedId]);

  const createAssistantFromTemplate = useCallback((templateId: AssistantTemplateId) => {
    const assistant = buildAssistantFromTemplate(templateId);
    publishAssistants([assistant, ...readStoredAssistants()]);
    setSelection({ observedInitialId: initialSelectedId, requestedId: assistant.id });
    return assistant;
  }, [initialSelectedId]);

  const duplicateAssistant = useCallback((id: string) => {
    const current = readStoredAssistants();
    const target = current.find((assistant) => assistant.id === id);
    if (!target) return undefined;
    const now = new Date().toISOString();
    const duplicated: AcalysAssistant = {
      ...structuredClone(target),
      id: crypto.randomUUID(),
      name: `${target.name} (Copy)`,
      version: "v1",
      createdAt: now,
      updatedAt: now,
    };
    publishAssistants([duplicated, ...current]);
    setSelection({ observedInitialId: initialSelectedId, requestedId: duplicated.id });
    return duplicated;
  }, [initialSelectedId]);

  const deleteAssistant = useCallback(async (id: string) => {
    await deleteAssistantRequest(id);
    publishAssistants(readStoredAssistants().filter((assistant) => assistant.id !== id));
  }, []);

  const reorderAssistants = useCallback((orderedIds: string[]) => {
    const current = readStoredAssistants();
    const byId = new Map(current.map((assistant) => [assistant.id, assistant]));
    const ordered = orderedIds.flatMap((id) => {
      const assistant = byId.get(id);
      if (!assistant) return [];
      byId.delete(id);
      return [assistant];
    });
    publishAssistants([...ordered, ...byId.values()]);
  }, []);

  return {
    assistants,
    hydrated,
    loadError,
    reloadAssistants: () => setReloadToken((token) => token + 1),
    selectedId,
    setSelectedId,
    selectedAssistant,
    activeTab,
    setActiveTab,
    activeConfigDrawerSection,
    setActiveConfigDrawerSection,
    updateAssistant,
    updateModelConfig,
    updateVoiceConfig,
    updateTranscriberConfig,
    updateAnalysisConfig,
    updateAdvancedConfig,
    createAssistant,
    createAssistantFromTemplate,
    duplicateAssistant,
    deleteAssistant,
    reorderAssistants,
    isCallActive,
    setIsCallActive,
    isMuted,
    setIsMuted,
    callDurationSeconds,
    setCallDurationSeconds,
    isComposerOpen,
    setIsComposerOpen,
  };
}
