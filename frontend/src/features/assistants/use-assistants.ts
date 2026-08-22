"use client";

import { useState, useCallback } from "react";
import { AcalysAssistant, AssistantCallLog, ConfigCardSection } from "@/types/acalys-assistant";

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
      speed: 1.0,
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
        2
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
      speed: 1.0,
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

/**
 * `initialSelectedId` lets a deep link (e.g. the Logs table's Assistant column,
 * `/assistants?assistant=<id>`) open straight onto that assistant. Unknown ids
 * fall back to the first assistant rather than leaving the editor empty.
 */
export function useAssistants(initialSelectedId?: string) {
  const [assistants, setAssistants] = useState<AcalysAssistant[]>(INITIAL_ASSISTANTS);
  const [selectedId, setSelectedId] = useState<string>(
    initialSelectedId && INITIAL_ASSISTANTS.some((a) => a.id === initialSelectedId)
      ? initialSelectedId
      : INITIAL_ASSISTANTS[0].id,
  );
  const [activeTab, setActiveTab] = useState<"assistant" | "logs" | "tools" | "analysis" | "advanced">("assistant");
  const [activeConfigDrawerSection, setActiveConfigDrawerSection] = useState<ConfigCardSection | null>(null);
  
  // Call Simulator state
  const [isCallActive, setIsCallActive] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [callDurationSeconds, setCallDurationSeconds] = useState(0);

  // Composer AI state
  const [isComposerOpen, setIsComposerOpen] = useState(false);

  const selectedAssistant = assistants.find((a) => a.id === selectedId) || assistants[0];

  const updateAssistant = useCallback((id: string, updates: Partial<AcalysAssistant>) => {
    setAssistants((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...updates, updatedAt: new Date().toISOString() } : item))
    );
  }, []);

  const updateModelConfig = useCallback((id: string, updates: Partial<AcalysAssistant["model"]>) => {
    setAssistants((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              model: { ...item.model, ...updates },
              updatedAt: new Date().toISOString(),
            }
          : item
      )
    );
  }, []);

  const updateVoiceConfig = useCallback((id: string, updates: Partial<AcalysAssistant["voice"]>) => {
    setAssistants((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              voice: { ...item.voice, ...updates },
              updatedAt: new Date().toISOString(),
            }
          : item
      )
    );
  }, []);

  const updateTranscriberConfig = useCallback((id: string, updates: Partial<AcalysAssistant["transcriber"]>) => {
    setAssistants((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              transcriber: { ...item.transcriber, ...updates },
              updatedAt: new Date().toISOString(),
            }
          : item
      )
    );
  }, []);

  const updateAnalysisConfig = useCallback((id: string, updates: Partial<AcalysAssistant["analysis"]>) => {
    setAssistants((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              analysis: { ...item.analysis, ...updates },
              updatedAt: new Date().toISOString(),
            }
          : item
      )
    );
  }, []);

  const updateAdvancedConfig = useCallback((id: string, updates: Partial<AcalysAssistant["advanced"]>) => {
    setAssistants((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              advanced: { ...item.advanced, ...updates },
              updatedAt: new Date().toISOString(),
            }
          : item
      )
    );
  }, []);

  const createAssistant = useCallback(() => {
    const newId = crypto.randomUUID();
    const newAssistant: AcalysAssistant = {
      id: newId,
      name: `New Assistant ${assistants.length + 1}`,
      version: "v1",
      orgId: "org_default_acalys",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      transcriber: { provider: "deepgram", model: "Nova 3", language: "en-US" },
      model: {
        provider: "openai",
        model: "gpt-4o",
        temperature: 0.7,
        firstMessageMode: "assistant-speaks-first",
        firstMessage: "Hello, how can I help you today?",
        systemPrompt: "You are a helpful voice assistant built on Acalys AI.",
      },
      voice: { provider: "acalys", voiceId: "elliot-acalys-001", name: "Elliot" },
      tools: [
        { id: crypto.randomUUID(), type: "endCall", name: "End Call", description: "Ends the call", enabled: true }
      ],
      analysis: {
        structuredDataSchema: "{}",
        summaryPrompt: "Summarize call outcome.",
        successEvaluationPrompt: "Did the call succeed?",
        successEvaluationRubric: "Checklist",
      },
      advanced: {
        silenceTimeoutSeconds: 30,
        maxDurationSeconds: 600,
        backgroundSound: "off",
        recordingEnabled: true,
        privacyMode: false,
        serverUrl: "",
        serverUrlSecret: "",
      },
      files: [],
    };
    setAssistants((prev) => [newAssistant, ...prev]);
    setSelectedId(newId);
    return newAssistant;
  }, [assistants.length]);

  const duplicateAssistant = useCallback((id: string) => {
    const target = assistants.find((a) => a.id === id);
    if (!target) return;
    const duplicated: AcalysAssistant = {
      ...JSON.parse(JSON.stringify(target)),
      id: crypto.randomUUID(),
      name: `${target.name} (Copy)`,
      version: "v1",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    setAssistants((prev) => [duplicated, ...prev]);
    setSelectedId(duplicated.id);
  }, [assistants]);

  const deleteAssistant = useCallback((id: string) => {
    setAssistants((prev) => {
      const next = prev.filter((a) => a.id !== id);
      if (next.length > 0 && selectedId === id) {
        setSelectedId(next[0].id);
      }
      return next;
    });
  }, [selectedId]);

  return {
    assistants,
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
    duplicateAssistant,
    deleteAssistant,
    // Call controls
    isCallActive,
    setIsCallActive,
    isMuted,
    setIsMuted,
    callDurationSeconds,
    setCallDurationSeconds,
    // Composer modal
    isComposerOpen,
    setIsComposerOpen,
  };
}
