"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  createAssistant as createAssistantRequest,
  duplicateAssistant as duplicateAssistantRequest,
  reorderAssistants as reorderAssistantsRequest,
  fetchAssistantRevision,
  patchAssistant,
  patchAssistantSection,
  type AssistantSaveResult,
  deleteAssistant as deleteAssistantRequest,
  listAssistants,
  type DashboardAssistant,
} from "@/lib/api/assistants";
import type { AcalysAssistant, AssistantCallLog, ConfigCardSection } from "@/types/acalys-assistant";
import { ASSISTANT_EDITOR_TAB_IDS, type AssistantEditorTabId } from "@/features/assistants/AssistantEditorTabs";
import { useUrlTab } from "@/lib/url-state";
import {
  createAssistantFromTemplate as buildAssistantFromTemplate,
  createScratchAssistant,
  type AssistantTemplateId,
} from "./assistant-templates";
import {
  excluded,
  persisted,
  persistedArray,
  persistedObject,
  persistedUnion,
  sanitizeForStorage,
  sanitizeStoredEntry,
} from "@/lib/secret-safe-storage";

/**
 * Exactly what this store may put in browser storage.
 *
 * Derived from `AcalysAssistant` field by field rather than inferred at runtime, so a field
 * added to the type without being added here is NOT persisted. Lower risk than it sounds for
 * this store in particular: since Assistant edits go to the API, this is a cache of server
 * truth rather than the record itself, and a dropped field returns on the next load.
 *
 * `advanced.serverUrlSecret` is deliberately ABSENT. It is credential material, it belongs in
 * the encrypted server-side store, and under an allowlist it stops being persisted because
 * nobody declared it -- no rule required.
 */
const PERSISTABLE_ASSISTANTS = persistedArray(
  persistedObject({
    id: persisted,
    name: persisted,
    version: persisted,
    orgId: persisted,
    folderId: persisted,
    createdAt: persisted,
    updatedAt: persisted,
    platformWebhookUrl: persisted,
    transcriber: persistedObject({ provider: persisted, model: persisted, language: persisted }),
    model: persistedObject({
      provider: persisted,
      model: persisted,
      temperature: persisted,
      maxTokens: persisted,
      systemPrompt: persisted,
      firstMessage: persisted,
      firstMessageMode: persisted,
    }),
    voice: persistedObject({
      provider: persisted,
      voiceId: persisted,
      name: persisted,
      model: persisted,
      speed: persisted,
      stability: persisted,
      similarityBoost: persisted,
      cachingEnabled: persisted,
      chunkPlan: persistedObject({
        enabled: persisted,
        minCharacters: persisted,
        punctuationBoundaries: persisted,
        formatPlan: persistedObject({
          enabled: persisted,
          numberToDigitsCutoff: persisted,
          formattersEnabled: persisted,
          replacements: persistedArray(
            persistedObject({
              type: persisted,
              key: persisted,
              regex: persisted,
              value: persisted,
              replaceAllEnabled: persisted,
              options: persistedArray(
                persistedObject({
                  type: persisted,
                  enabled: persisted,
                }),
              ),
            }),
          ),
        }),
      }),
      fallbackPlan: persistedObject({
        voices: persistedArray(
          persistedObject({
            provider: persisted,
            voiceId: persisted,
            name: persisted,
            model: persisted,
            speed: persisted,
            stability: persisted,
            similarityBoost: persisted,
            cachingEnabled: persisted,
          }),
        ),
      }),
    }),
    tools: persistedArray(
      persistedObject({
        id: persisted,
        parameters: excluded(
          "an arbitrary JSON Schema owned by the server-side Tool; the editor reads tools through the bindings API, this cache is only read for tool counts, and no write path sends cached tools back",
        ),
        type: persisted,
        name: persisted,
        description: persisted,
        enabled: persisted,
        functionName: persisted,
        destNumber: persisted,
      }),
    ),
    analysis: persistedObject({
      structuredDataSchema: persisted,
      summaryPrompt: persisted,
      successEvaluationPrompt: persisted,
      successEvaluationRubric: persisted,
    }),
    advanced: persistedObject({
      privacyMode: persisted,
      recordingEnabled: persisted,
      backgroundSound: persisted,
      silenceTimeoutSeconds: persisted,
      maxDurationSeconds: persisted,
      // Added to the Assistant type on main after this allowlist was first written (voicemail,
      // transcript and logging primitives). Undeclared, they were silently dropped from the cache.
      voicemailMessage: persisted,
      voicemailDetection: persistedUnion(persisted, persistedObject({
        detector: persisted,
        type: persisted,
        beepMaxWaitSeconds: persisted,
        backoff: persistedObject({ startAtSeconds: persisted, frequencySeconds: persisted, maxRetries: persisted }),
        carrier: persistedObject({
          detectionTypes: persistedArray(persisted),
          timeoutSeconds: persisted,
          speechThresholdMs: persisted,
          speechEndThresholdMs: persisted,
          silenceTimeoutMs: persisted,
        }),
      })),
      voicemailAudio: persistedUnion(persisted, persistedObject({ url: persisted, sha256: persisted })),
      endCallMessage: persisted,
      endCallPhrases: persistedArray(persisted),
      fullMessageHistoryEnabled: persisted,
      loggingEnabled: persisted,
      transcriptPlan: persistedObject({ enabled: persisted, assistantName: persisted, userName: persisted }),
      serverUrlSecret: excluded("credential material; it belongs in the encrypted server-side store, never in browser storage"),
    }),
    files: persistedArray(persistedObject({ id: persisted, name: persisted, size: persisted })),
  }),
);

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
      transcriptPlan: { enabled: true, assistantName: "", userName: "" },
      loggingEnabled: true,
      privacyMode: false,
      fullMessageHistoryEnabled: false,
      voicemailMessage: "",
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
      transcriptPlan: { enabled: true, assistantName: "", userName: "" },
      loggingEnabled: true,
      privacyMode: false,
      fullMessageHistoryEnabled: false,
      voicemailMessage: "",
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
      transcriptPlan: { enabled: true, assistantName: "", userName: "" },
      loggingEnabled: true,
      privacyMode: false,
      fullMessageHistoryEnabled: false,
      voicemailMessage: "",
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

  // Sanitized before parsing, through the same boundary the settings and notifier stores use.
  // An Assistant carries `advanced.serverUrlSecret`, which is credential material by name, and
  // the shape is one UI wiring away from holding a real value -- at which point this store
  // would have leaked it to browser storage with nobody noticing.
  let clean = raw;
  if (raw !== null) {
    const action = sanitizeStoredEntry(raw);
    if (action.kind === "remove") {
      clean = null;
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // A cleanup that cannot be written is still applied in memory below.
      }
    } else if (action.kind === "rewrite") {
      clean = action.raw;
      try {
        window.localStorage.setItem(STORAGE_KEY, action.raw);
      } catch {
        // Full or read-only storage. The sanitized value is still what this session uses;
        // letting this throw would discard every Assistant over a failed cleanup write.
      }
    }
  }

  cachedStorageValue = clean;
  cachedAssistants = parseStoredAssistants(clean);
  return cachedAssistants;
}

function publishAssistants(next: AcalysAssistant[]) {
  cachedAssistants = next;
  // The in-memory list keeps what the editor is working with; only what reaches storage is
  // stripped. Secret material belongs in the encrypted server-side store, never here.
  const { value, removed, undeclared } = sanitizeForStorage(next, PERSISTABLE_ASSISTANTS);
  if (undeclared.length > 0 && process.env.NODE_ENV !== "production") {
    console.error(
      `Assistant fields not persisted because they are not declared persistable: ${undeclared.join(", ")}`,
    );
  }
  if (removed.length > 0 && process.env.NODE_ENV !== "production") {
    console.error(
      `Refusing to persist secret-bearing Assistant fields to browser storage: ${removed.join(", ")}`,
    );
  }
  const raw = JSON.stringify(value);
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
    // Without this the Advanced section was saved but never read back, so a reload showed the
    // local default over whatever the server actually held.
    ...(assistant.advanced ? { advanced: assistant.advanced as AcalysAssistant["advanced"] } : {}),
    ...(assistant.files ? { files: assistant.files } : {}),
  };
}

/**
 * The latest ETag per Assistant, sent back as If-Match on the next save.
 *
 * Module-level rather than component state because the editor unmounts and remounts as tabs
 * change, and a revision forgotten on unmount would turn every save after it into a blind
 * overwrite of whatever landed in between.
 */
const assistantRevisions = new Map<string, string>();

/**
 * Every field the Assistant PATCH endpoint accepts.
 *
 * This mirrors the server's schema exactly. It is a list rather than "send whatever the caller
 * passed" because that schema is strict: one server-owned field in the body and the whole
 * request is rejected, so a rename would fail because `createdAt` came along with it.
 */
const PATCHABLE_FIELDS = [
  "name",
  "version",
  "folderId",
  "transcriber",
  "model",
  "voice",
  "tools",
  "analysis",
  "advanced",
  "platformWebhookUrl",
  "files",
] as const;

/**
 * Fields the server owns. A caller may hold them on its local copy, but they are identity and
 * audit values that only the server assigns, so they are dropped deliberately.
 */
const SERVER_OWNED_FIELDS = ["id", "orgId", "createdAt", "updatedAt"] as const;

/**
 * The request body for a top-level Assistant edit.
 *
 * Anything neither patchable nor server-owned throws rather than being quietly dropped. A
 * field that silently vanishes on its way to the API is exactly how a form ends up looking
 * saved while the value never left the browser -- the failure this whole change exists to
 * remove, and it should not be reintroduced one field at a time.
 */
function patchableUpdates(updates: Partial<AcalysAssistant>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of Object.keys(updates)) {
    if ((PATCHABLE_FIELDS as readonly string[]).includes(field)) {
      body[field] = updates[field as keyof AcalysAssistant];
      continue;
    }
    if ((SERVER_OWNED_FIELDS as readonly string[]).includes(field)) continue;
    throw new Error(
      `Cannot save Assistant field "${field}": the API does not accept it. Add it to the server schema and to PATCHABLE_FIELDS, or route it through its own endpoint.`,
    );
  }
  return body;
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

  const [saveError, setSaveError] = useState<string | null>(null);
  const writeChains = useRef(new Map<string, Promise<void>>());

  /**
   * Apply an edit locally, then persist it.
   *
   * Edits used to be written to browser storage and nothing else, so a customer's Assistant
   * configuration never reached the API that already stores it -- it lived in one browser and
   * was invisible to the runtime, to other members of the organization, and to every other
   * device.
   *
   * The local write stays as an optimistic view. Writes are serialized per Assistant so rapid
   * keystrokes cannot race with the same revision; a rejected chain reloads server authority.
   * The revision goes out as If-Match, so a stale editor conflicts instead of silently
   * overwriting a concurrent change.
   */
  const persist = useCallback(
    async (
      id: string,
      apply: (assistant: AcalysAssistant) => AcalysAssistant,
      send: (revision?: string) => Promise<AssistantSaveResult>,
    ) => {
      publishAssistants(readStoredAssistants().map((item) => (item.id === id ? apply(item) : item)));
      const save = async () => {
        try {
        // Fail closed on an unknown revision. The list endpoint returns Assistants without
        // their ETags, so after a reload nothing here knows one, and a save without If-Match
        // is applied unconditionally by the server -- a blind overwrite of whatever landed in
        // between. One GET before the first save is what makes the protection real.
        let revision = assistantRevisions.get(id);
        if (!revision) {
          revision = await fetchAssistantRevision(id);
          if (revision) assistantRevisions.set(id, revision);
        }
        const result = await send(revision);
        if (result.revision) assistantRevisions.set(id, result.revision);
        setSaveError(null);
        } catch (error) {
          // Do not restore the snapshot captured before this edit: later optimistic edits may
          // already be visible, and rolling the old snapshot back would erase them. Reload the
          // server authority after the serialized chain settles instead.
          setSaveError(error instanceof Error ? error.message : "Could not save the Assistant.");
          assistantRevisions.delete(id);
          setReloadToken((token) => token + 1);
        }
      };
      const previous = writeChains.current.get(id) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(save);
      writeChains.current.set(id, operation);
      void operation.finally(() => {
        if (writeChains.current.get(id) === operation) writeChains.current.delete(id);
      });
    },
    [],
  );

  const updateAssistant = useCallback((id: string, updates: Partial<AcalysAssistant>) => {
    const body = patchableUpdates(updates);
    if (Object.keys(body).length === 0) return;
    void persist(
      id,
      // The same filtered body is applied locally. Spreading the raw updates would write a
      // server-owned field -- a forged id, another organization's orgId -- into the cache,
      // and nothing on the success path repairs it.
      (item) => ({ ...item, ...body, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistant(id, body, revision),
    );
  }, [persist]);

  const updateModelConfig = useCallback((id: string, updates: Partial<AcalysAssistant["model"]>) => {
    void persist(
      id,
      (item) => ({ ...item, model: { ...item.model, ...updates }, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistantSection(id, "model", updates as Record<string, unknown>, revision),
    );
  }, [persist]);

  const updateVoiceConfig = useCallback((id: string, updates: Partial<AcalysAssistant["voice"]>) => {
    void persist(
      id,
      (item) => ({ ...item, voice: { ...item.voice, ...updates }, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistantSection(id, "voice", updates as Record<string, unknown>, revision),
    );
  }, [persist]);

  const updateTranscriberConfig = useCallback((id: string, updates: Partial<AcalysAssistant["transcriber"]>) => {
    void persist(
      id,
      (item) => ({ ...item, transcriber: { ...item.transcriber, ...updates }, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistantSection(id, "transcriber", updates as Record<string, unknown>, revision),
    );
  }, [persist]);

  const updateAnalysisConfig = useCallback((id: string, updates: Partial<AcalysAssistant["analysis"]>) => {
    void persist(
      id,
      (item) => ({ ...item, analysis: { ...item.analysis, ...updates }, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistantSection(id, "analysis", updates as Record<string, unknown>, revision),
    );
  }, [persist]);

  const updateAdvancedConfig = useCallback((id: string, updates: Partial<AcalysAssistant["advanced"]>) => {
    void persist(
      id,
      (item) => ({ ...item, advanced: { ...item.advanced, ...updates }, updatedAt: new Date().toISOString() }),
      (revision) => patchAssistantSection(id, "advanced", updates as Record<string, unknown>, revision),
    );
  }, [persist]);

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

  const createAssistantFromTemplate = useCallback(async (templateId: AssistantTemplateId) => {
    const draft = buildAssistantFromTemplate(templateId);
    // The template's whole configuration goes in the create request. Creating it bare and
    // patching afterwards would leave the stored Assistant briefly unlike the template, and
    // not like it at all if the follow-up never landed.
    const created = await createAssistantRequest({
      name: draft.name,
      version: draft.version,
      transcriber: draft.transcriber,
      model: draft.model,
      voice: draft.voice,
      tools: draft.tools,
      analysis: draft.analysis,
      advanced: draft.advanced,
      files: draft.files,
    });
    // The server's identity, not a locally invented one: an id that exists only in this
    // browser would 404 on every later request for it.
    const assistant = fromServer(created, draft);
    publishAssistants([assistant, ...readStoredAssistants()]);
    setSelection({ observedInitialId: initialSelectedId, requestedId: assistant.id });
    return assistant;
  }, [initialSelectedId]);

  const duplicateAssistant = useCallback(async (id: string) => {
    await writeChains.current.get(id);
    const current = readStoredAssistants();
    const target = current.find((assistant) => assistant.id === id);
    if (!target) return undefined;
    // Copied by the server from what it stores, rather than assembled here from what this
    // browser happens to have loaded, and given a real identity instead of a randomUUID()
    // that exists nowhere else. The idempotency key makes a retry after a lost response
    // return the original copy instead of making a second one.
    const created = await duplicateAssistantRequest(id, crypto.randomUUID());
    const duplicated = fromServer(created, target);
    publishAssistants([duplicated, ...current]);
    setSelection({ observedInitialId: initialSelectedId, requestedId: duplicated.id });
    return duplicated;
  }, [initialSelectedId]);

  const deleteAssistant = useCallback(async (id: string) => {
    await writeChains.current.get(id);
    await deleteAssistantRequest(id);
    publishAssistants(readStoredAssistants().filter((assistant) => assistant.id !== id));
  }, []);

  const reorderLocally = useCallback((orderedIds: string[]) => {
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

  const reorderAssistants = useCallback((orderedIds: string[], folderId: string | null = null) => {
    // Shown immediately, then saved. The order used to be local only, so the list came back
    // in creation order on the next load however it had been arranged.
    reorderLocally(orderedIds);
    void reorderAssistantsRequest(orderedIds, folderId).catch((error: unknown) => {
      setSaveError(error instanceof Error ? error.message : "Could not save the Assistant order.");
      // Reload rather than guess at the previous order: the server is what decides, and an
      // invented rollback could differ from what it actually holds.
      setReloadToken((token) => token + 1);
    });
  }, [reorderLocally]);

  return {
    assistants,
    hydrated,
    loadError,
    saveError,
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
