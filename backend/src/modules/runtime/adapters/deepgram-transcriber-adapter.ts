import { stt } from "@livekit/agents";
import { STT } from "@livekit/agents-plugin-deepgram";
import { AudioFrame } from "@livekit/rtc-node";
import type { RuntimeAudioFrame, TranscriberAdapter, TranscriberSession } from "../runtime-adapters.js";

export class DeepgramTranscriberAdapter implements TranscriberAdapter {
  constructor(private readonly apiKey: string) {}

  async open(input: { sessionId: string; model: string; language: string }, signal: AbortSignal): Promise<TranscriberSession> {
    if (signal.aborted) throw new DOMException("Transcriber open aborted.", "AbortError");
    const engine = new STT({
      apiKey: this.apiKey,
      model: input.model.trim().toLowerCase().replace(/\s+/g, "-"),
      language: input.language,
      interimResults: true,
      sampleRate: 16_000,
      numChannels: 1,
    });
    const session = new DeepgramTranscriberSession(engine);
    session.start();
    if (signal.aborted) {
      await session.close();
      throw new DOMException("Transcriber open aborted.", "AbortError");
    }
    return session;
  }
}

class DeepgramTranscriberSession implements TranscriberSession {
  private readonly stream;
  private transcriptHandler: Parameters<TranscriberSession["onTranscript"]>[0] = () => undefined;
  private speechHandler: Parameters<TranscriberSession["onSpeechStart"]>[0] = () => undefined;
  private errorHandler: Parameters<TranscriberSession["onError"]>[0] = NOOP_TRANSCRIBER_ERROR_HANDLER;
  private finalSegments: string[] = [];
  private closed = false;
  private pendingError: Error | null = null;

  constructor(private readonly engine: STT) { this.stream = engine.stream(); }

  start(): void { void this.consume(); }
  onTranscript(handler: Parameters<TranscriberSession["onTranscript"]>[0]): void { this.transcriptHandler = handler; }
  onSpeechStart(handler: Parameters<TranscriberSession["onSpeechStart"]>[0]): void { this.speechHandler = handler; }
  onError(handler: Parameters<TranscriberSession["onError"]>[0]): void {
    this.errorHandler = handler;
    if (this.pendingError) {
      const pending = this.pendingError;
      this.pendingError = null;
      void Promise.resolve(handler(pending)).catch(() => undefined);
    }
  }

  async send(frame: RuntimeAudioFrame): Promise<void> {
    if (this.closed) return;
    if (frame.data.byteLength % 2 !== 0) throw new Error("Transcriber input must be PCM16 audio.");
    const bytes = frame.data.slice();
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    this.stream.pushFrame(new AudioFrame(samples, frame.sampleRateHz, frame.channels, samples.length / frame.channels));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stream.endInput();
    this.stream.close();
    await this.engine.close();
  }

  private async consume(): Promise<void> {
    try {
      for await (const event of this.stream) {
        if (this.closed) return;
        const text = event.alternatives?.[0]?.text?.trim() ?? "";
        if (event.type === stt.SpeechEventType.START_OF_SPEECH) {
          this.finalSegments = [];
          await this.speechHandler();
        } else if (event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT && text) {
          await this.transcriptHandler({ text, isFinal: false });
        } else if (event.type === stt.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.finalSegments.push(text);
        } else if (event.type === stt.SpeechEventType.END_OF_SPEECH) {
          const utterance = text || this.finalSegments.join(" ").trim();
          this.finalSegments = [];
          if (utterance) await this.transcriptHandler({ text: utterance, isFinal: true });
        }
      }
      if (!this.closed) throw new Error("Transcriber stream ended unexpectedly.");
    } catch (error) {
      if (!this.closed) {
        const normalized = error instanceof Error ? error : new Error("Transcriber stream failed.");
        if (this.errorHandler === NOOP_TRANSCRIBER_ERROR_HANDLER) this.pendingError = normalized;
        else await this.errorHandler(normalized);
      }
    }
  }
}

const NOOP_TRANSCRIBER_ERROR_HANDLER = (_error: Error): void => undefined;
