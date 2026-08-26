export type RuntimeAudioFrame = {
  data: Uint8Array;
  sampleRateHz: number;
  channels: 1 | 2;
};

export type RuntimeTranscript = {
  text: string;
  isFinal: boolean;
};

export type RuntimeConversationMessage = {
  role: "user" | "assistant";
  content: string;
};

export type RuntimeModelRequest = {
  systemPrompt: string;
  messages: readonly RuntimeConversationMessage[];
  model: string;
  temperature: number;
  maxTokens?: number;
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
  publishAudio(frame: RuntimeAudioFrame, signal: AbortSignal): Promise<void>;
  clearPublishedAudio(): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeAdapter {
  open(input: { sessionId: string; callId: string }, signal: AbortSignal): Promise<RealtimeSession>;
}

export interface TranscriberSession {
  onTranscript(handler: (transcript: RuntimeTranscript) => void | Promise<void>): void;
  send(frame: RuntimeAudioFrame): Promise<void>;
  close(): Promise<void>;
}

export interface TranscriberAdapter {
  open(input: { sessionId: string; model: string; language: string }, signal: AbortSignal): Promise<TranscriberSession>;
}

export interface ModelAdapter {
  generate(input: RuntimeModelRequest, signal: AbortSignal): Promise<string>;
}

export interface VoiceAdapter {
  synthesize(input: RuntimeVoiceRequest, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame>;
}
