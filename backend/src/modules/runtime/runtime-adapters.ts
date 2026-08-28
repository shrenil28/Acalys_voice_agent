export type RuntimeAudioFrame = {
  data: Uint8Array;
  sampleRateHz: number;
  channels: 1 | 2;
};

export type RuntimeTranscript = {
  text: string;
  isFinal: boolean;
};

/** One tool invocation the model asked for. `arguments` is raw JSON as the model emitted it. */
export type RuntimeToolCall = {
  callId: string;
  name: string;
  arguments: string;
};

/**
 * A tool as advertised to the model.
 *
 * `parameters` is JSON Schema. It comes from the published Assistant version, so it is
 * customer-authored and must never be trusted as executable anything -- it only shapes what
 * the model is told it may send.
 */
export type RuntimeToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/**
 * One conversational item.
 *
 * A single shape rather than a union, because every consumer (history, the model adapter,
 * future transcript persistence) has to walk the same list. `toolCalls` is present only on an
 * assistant item that requested tools; `toolCallId` only on a tool result.
 */
export type RuntimeConversationMessage = {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: readonly RuntimeToolCall[];
  toolCallId?: string;
  /** Set on a tool result the runtime could not complete, so the model can recover. */
  isError?: boolean;
};

/**
 * A conversation message plus its durable logical identity.
 *
 * The identity is INTERNAL. `RuntimeConversationMessage` above is what a provider sees, and it
 * deliberately stays free of Acalys persistence identifiers -- sending our row ids to an LLM
 * would leak internal structure into a third party's logs for no benefit.
 *
 * Kept as one envelope rather than a parallel id array because two arrays that must stay in
 * lockstep eventually will not, and the failure would silently mis-attribute conversation.
 */
export type RuntimeContextMessage = {
  readonly logicalMessageId: string;
  readonly message: RuntimeConversationMessage;
};

export type RuntimeModelResponse = {
  text: string;
  toolCalls: readonly RuntimeToolCall[];
};

export type RuntimeModelRequest = {
  systemPrompt: string;
  messages: readonly RuntimeConversationMessage[];
  model: string;
  temperature: number;
  maxTokens?: number;
  /** Empty means the model must not be offered any tool. */
  tools?: readonly RuntimeToolDefinition[];
};

export type RuntimeVoiceRequest = {
  text: string;
  voiceId: string;
  model?: string;
  speed?: number;
};

export interface RealtimeSession {
  onParticipantAudio(handler: (frame: RuntimeAudioFrame) => void | Promise<void>): void;
  /** Provider VAD signal. Raw audio alone is not sufficient because noise must not barge in. */
  onParticipantSpeechStart(handler: () => void | Promise<void>): void;
  onParticipantLeft(handler: () => void | Promise<void>): void;
  /** Fatal background media failures which cannot surface through publishAudio(). */
  onError(handler: (error: Error) => void | Promise<void>): void;
  publishAudio(frame: RuntimeAudioFrame, signal: AbortSignal): Promise<void>;
  clearPublishedAudio(): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeAdapter {
  open(input: { sessionId: string; callId: string }, signal: AbortSignal): Promise<RealtimeSession>;
}

export interface TranscriberSession {
  onTranscript(handler: (transcript: RuntimeTranscript) => void | Promise<void>): void;
  /** Provider VAD is the authoritative fallback when realtime transport VAD is unavailable. */
  onSpeechStart(handler: () => void | Promise<void>): void;
  /** Fatal WebSocket/stream failures which happen independently of send(). */
  onError(handler: (error: Error) => void | Promise<void>): void;
  send(frame: RuntimeAudioFrame): Promise<void>;
  close(): Promise<void>;
}

export interface TranscriberAdapter {
  open(input: { sessionId: string; model: string; language: string }, signal: AbortSignal): Promise<TranscriberSession>;
}

export interface ModelAdapter {
  generate(input: RuntimeModelRequest, signal: AbortSignal): Promise<RuntimeModelResponse>;
}

export interface VoiceAdapter {
  synthesize(input: RuntimeVoiceRequest, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame>;
}
