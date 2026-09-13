import type { AcalysAssistant } from "@/types/acalys-assistant";

export type AssistantTemplateId =
  | "customer-support"
  | "sales-sdr"
  | "appointment-scheduler"
  | "inbound-router";

export type AssistantTemplate = {
  id: AssistantTemplateId;
  name: string;
  description: string;
  providers: string;
};

export const ASSISTANT_TEMPLATES: readonly AssistantTemplate[] = [
  {
    id: "customer-support",
    name: "Customer Support Agent",
    description: "Resolve common questions, troubleshoot issues, and hand off when needed.",
    providers: "Deepgram · OpenAI · Acalys",
  },
  {
    id: "sales-sdr",
    name: "Sales SDR Qualifier",
    description: "Qualify inbound leads, capture intent, and book the right next step.",
    providers: "Deepgram · Anthropic · Acalys",
  },
  {
    id: "appointment-scheduler",
    name: "Appointment Scheduler",
    description: "Collect scheduling details, confirm availability, and keep calls concise.",
    providers: "Deepgram · OpenAI · Acalys",
  },
  {
    id: "inbound-router",
    name: "Inbound Call Router",
    description: "Understand why someone is calling and route them to the right destination.",
    providers: "Deepgram · OpenAI · Acalys",
  },
] as const;

function baseAssistant(id: string, name: string, now: string): AcalysAssistant {
  return {
    id,
    name,
    version: "v1",
    orgId: "org_default_acalys",
    folderId: null,
    createdAt: now,
    updatedAt: now,
    transcriber: {
      provider: "deepgram",
      model: "nova-3",
      language: "en-US",
    },
    model: {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.7,
      maxTokens: 500,
      firstMessageMode: "assistant-speaks-first",
      firstMessage: "Hello, how can I help you today?",
      systemPrompt: "You are a helpful voice assistant built on Acalys AI.",
    },
    voice: {
      provider: "acalys",
      voiceId: "elliot-acalys-001",
      name: "Elliot",
      speed: 1,
    },
    tools: [
      {
        id: crypto.randomUUID(),
        type: "endCall",
        name: "End Call",
        description: "Gracefully ends the call when the conversation is complete.",
        enabled: true,
      },
    ],
    analysis: {
      structuredDataSchema: "{}",
      summaryPrompt: "Summarize the important details and outcome of the call.",
      successEvaluationPrompt: "Did the assistant complete the caller's requested task?",
      successEvaluationRubric: "Checklist",
    },
    advanced: {
      silenceTimeoutSeconds: 30,
      maxDurationSeconds: 600,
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
  };
}

export function createScratchAssistant(sequence: number): AcalysAssistant {
  const now = new Date().toISOString();
  return baseAssistant(crypto.randomUUID(), `New Assistant ${sequence}`, now);
}

export function createAssistantFromTemplate(templateId: AssistantTemplateId): AcalysAssistant {
  const template = ASSISTANT_TEMPLATES.find((item) => item.id === templateId);
  if (!template) throw new Error(`Unknown Assistant template: ${templateId}`);

  const now = new Date().toISOString();
  const assistant = baseAssistant(crypto.randomUUID(), template.name, now);

  switch (templateId) {
    case "customer-support":
      return {
        ...assistant,
        model: {
          ...assistant.model,
          model: "gpt-4.1",
          temperature: 0.45,
          firstMessage: "Hi! Thanks for calling support. How can I help today?",
          systemPrompt:
            "You are a customer support voice agent. Identify the issue, ask only the questions needed to diagnose it, give clear next steps, and hand off when the request requires a human or privileged action. Never invent account details or completed actions.",
        },
      };
    case "sales-sdr":
      return {
        ...assistant,
        model: {
          ...assistant.model,
          provider: "anthropic",
          model: "claude-3-5-sonnet-20241022",
          temperature: 0.65,
          firstMessage: "Hi! Thanks for your interest. What are you hoping to improve with voice AI?",
          systemPrompt:
            "You are a concise sales development representative. Discover the caller's use case, urgency, current process, decision criteria, and next step. Do not fabricate pricing or capabilities. When there is a qualified fit, propose a clear follow-up.",
        },
      };
    case "appointment-scheduler":
      return {
        ...assistant,
        model: {
          ...assistant.model,
          temperature: 0.35,
          firstMessage: "Hello! I can help with scheduling. What appointment would you like to book or change?",
          systemPrompt:
            "You are an appointment scheduling voice assistant. Gather the minimum details needed to identify the service, preferred date and time, and caller identity. Confirm all important details aloud before finalizing. Never claim a slot is booked unless a scheduling tool confirms it.",
        },
      };
    case "inbound-router":
      return {
        ...assistant,
        model: {
          ...assistant.model,
          temperature: 0.3,
          firstMessage: "Thanks for calling. Tell me briefly what you need help with and I'll get you to the right place.",
          systemPrompt:
            "You are an inbound call router. Determine the caller's intent quickly, ask one clarifying question only when necessary, then route to the correct destination. Do not attempt to solve specialist requests yourself when a handoff is available.",
        },
        tools: [
          ...assistant.tools,
          {
            id: crypto.randomUUID(),
            type: "transferCall",
            name: "Transfer Call",
            description: "Transfers the caller to the selected destination.",
            enabled: true,
            destNumber: "",
          },
        ],
      };
  }
}

export function assistantProvidersLabel(assistant: AcalysAssistant): string {
  const title = (value: string) => value
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return [assistant.transcriber.provider, assistant.model.provider, assistant.voice.provider]
    .map(title)
    .join(" · ");
}
