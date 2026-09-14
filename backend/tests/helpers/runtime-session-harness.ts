import type {
  RealtimeAdapter,
  RealtimeSession,
  RuntimeAudioFrame,
  RuntimeModelRequest,
  RuntimeModelResponse,
  RuntimeTranscript,
  RuntimeVoiceRequest,
  TranscriberAdapter,
  TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";

const FRAME: RuntimeAudioFrame = { data: new Uint8Array([1, 2, 3]), sampleRateHz: 24_000, channels: 1 };

/**
 * Deterministic stand-ins for the four provider boundaries.
 *
 * Everything above them -- the session, its commit boundary, the transcript producer and the
 * database -- is real. These exist so a test can drive a conversation turn by turn without a
 * LiveKit room, a transcriber socket or a model.
 */
export function sessionHarness(options: {
  /** Answers, in order. A string is a plain reply; a function sees the request. */
  replies: Array<string | ((request: RuntimeModelRequest) => RuntimeModelResponse)>;
} = { replies: [] }) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const modelRequests: RuntimeModelRequest[] = [];
  const spoken: string[] = [];
  let replyIndex = 0;

  const realtimeSession: RealtimeSession = {
    onParticipantAudio() {},
    onParticipantSpeechStart() {},
    onParticipantLeft() {},
    onError() {},
    async publishAudio() {},
    async clearPublishedAudio() {},
    async awaitPlayout() { return "played" as const; },
    async close() {},
  };

  const transcriberSession: TranscriberSession = {
    onTranscript(handler) { transcriptHandler = handler; },
    onSpeechStart() {},
    onError() {},
    async send() {},
    async close() {},
  };

  const realtime: RealtimeAdapter = { async open() { return realtimeSession; } };
  const transcriber: TranscriberAdapter = { async open() { return transcriberSession; } };

  const model = {
    async generate(request: RuntimeModelRequest): Promise<RuntimeModelResponse> {
      modelRequests.push(request);
      const reply = options.replies[replyIndex] ?? "Understood.";
      replyIndex += 1;
      if (typeof reply === "function") return reply(request);
      return { text: reply, toolCalls: [] };
    },
  };

  const voice = {
    async *synthesize(request: RuntimeVoiceRequest): AsyncIterable<RuntimeAudioFrame> {
      spoken.push(request.text);
      yield FRAME;
    },
  };

  return {
    adapters: { realtime, transcriber, model, voice },
    modelRequests,
    spoken,
    /** Deliver a caller utterance. Interim transcripts must never reach the transcript. */
    async say(text: string, isFinal = true): Promise<void> {
      await transcriptHandler({ text, isFinal } as RuntimeTranscript);
    },
  };
}
