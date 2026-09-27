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
  /**
   * Waits until every frame published so far has actually played to the caller.
   *
   * `"played"` only when the output queue drained with no clear and no abort in between; anything
   * else is `"cleared"`. Publishing a frame is not hearing it -- a frame can sit in the output queue
   * and be discarded by a barge-in -- and the barge-in truth invariant commits to history only what
   * this reports as played.
   */
  awaitPlayout(signal: AbortSignal): Promise<"played" | "cleared">;
  /**
   * Press one key on the caller's leg (0-9, *, #, A-D). Absent where the transport has no
   * keypad, such as a web Call: the DTMF Tool then reports that nothing was pressed.
   */
  publishDtmf?(digit: string): Promise<void>;
  /** The caller's participant identity in the room: the leg a SIP REFER hands over. */
  callerIdentity?(): string;
  /** Any participant other than the caller leaving, e.g. a transfer destination hanging up. */
  onOtherParticipantLeft?(handler: (identity: string) => void | Promise<void>): void;
  close(): Promise<void>;
}

/** RFC 4733 telephone-event codes for keypad keys. */
export const DTMF_EVENT_CODES: Readonly<Record<string, number>> = {
  0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, "*": 10, "#": 11, A: 12, B: 13, C: 14, D: 15,
};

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

/** Token counts a provider reported for one model round trip. */
export type RuntimeModelUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The part of `inputTokens` served from the provider's prompt cache. */
  readonly cachedInputTokens: number;
};

/**
 * One event of a streamed model reply, in the order the provider produced it.
 *
 * - `text`: a delta, never empty; concatenated in order it is the spoken reply.
 * - `tool_call`: a complete call, emitted once its arguments are whole.
 * - `usage`: a running total; a later report supersedes an earlier one.
 *
 * The end of the reply is the end of the iterable -- a separate `done` event would be a second way
 * to say the same thing, and the two could disagree. Names carry no dot on purpose: dotted names
 * are the platform event namespace (`call.ended`), and these never reach the outbox.
 */
export type RuntimeModelEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_call"; readonly call: RuntimeToolCall }
  | { readonly type: "usage"; readonly usage: RuntimeModelUsage };

/**
 * A model adapter that streams.
 *
 * Every real adapter is one, and builds `generate()` from `stream()` through the shared
 * `collectModelStream`, so the two views cannot drift. The session still consumes `generate()`;
 * speaking from the stream as it arrives is the next runtime step.
 */
export interface StreamingModelAdapter extends ModelAdapter {
  stream(input: RuntimeModelRequest, signal: AbortSignal): AsyncIterable<RuntimeModelEvent>;
}

export interface VoiceAdapter {
  synthesize(input: RuntimeVoiceRequest, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame>;
}
