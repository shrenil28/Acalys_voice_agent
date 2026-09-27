import type { JobContext } from "@livekit/agents";
import {
  AudioFrame, AudioSource, AudioStream, LocalAudioTrack, RemoteAudioTrack, RoomEvent, TrackPublishOptions, TrackSource,
  type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication,
} from "@livekit/rtc-node";
import { DTMF_EVENT_CODES, type RealtimeAdapter, type RealtimeSession, type RuntimeAudioFrame } from "../runtime-adapters.js";
import { PlayoutTracker } from "./playout-tracker.js";

const OUTPUT_SAMPLE_RATE = 24_000;

function parseSessionMetadata(raw: string | undefined): string | null {
  try {
    const value = JSON.parse(raw ?? "") as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return Object.keys(record).length === 1 && typeof record.sessionId === "string" ? record.sessionId : null;
  } catch {
    return null;
  }
}

export class LiveKitRealtimeAdapter implements RealtimeAdapter {
  constructor(private readonly context: JobContext, private readonly caller: RemoteParticipant) {}

  async open(input: { sessionId: string; callId: string }, signal: AbortSignal): Promise<RealtimeSession> {
    if (signal.aborted) throw new DOMException("Runtime realtime open aborted.", "AbortError");
    if (!this.context.room.isConnected || !this.context.room.localParticipant) {
      throw new Error("Runtime worker is not connected to its assigned room.");
    }
    if (parseSessionMetadata(this.context.room.metadata) !== input.sessionId || parseSessionMetadata(this.caller.metadata) !== input.sessionId) {
      throw new Error("Runtime room or caller metadata does not match the admitted session.");
    }
    const session = new LiveKitRealtimeSession(this.context, this.caller);
    await session.initialize();
    if (signal.aborted) {
      await session.close();
      throw new DOMException("Runtime realtime open aborted.", "AbortError");
    }
    return session;
  }
}

class LiveKitRealtimeSession implements RealtimeSession {
  private readonly source = new AudioSource(OUTPUT_SAMPLE_RATE, 1, 250);
  /** Every clear goes through this, so a playout wait resolved by a barge-in never reads as played. */
  private readonly playout = new PlayoutTracker(this.source);
  private readonly outputTrack = LocalAudioTrack.createAudioTrack("acalys-runtime-audio", this.source);
  private inputReader: ReadableStreamDefaultReader<AudioFrame> | null = null;
  private audioHandler: (frame: RuntimeAudioFrame) => void | Promise<void> = NOOP_AUDIO_HANDLER;
  private speechHandler: () => void | Promise<void> = () => undefined;
  private leftHandler: () => void | Promise<void> = () => undefined;
  private otherLeftHandler: (identity: string) => void | Promise<void> = () => undefined;
  private errorHandler: (error: Error) => void | Promise<void> = NOOP_ERROR_HANDLER;
  private closed = false;
  private callerSpeaking = false;
  private pumpStarted = false;
  private callerAlreadyLeft = false;
  private pendingError: Error | null = null;

  constructor(private readonly context: JobContext, private readonly caller: RemoteParticipant) {}

  async initialize(): Promise<void> {
    await this.context.room.localParticipant!.publishTrack(this.outputTrack, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    this.context.room.on(RoomEvent.TrackSubscribed, this.onTrackSubscribed);
    this.context.room.on(RoomEvent.ParticipantDisconnected, this.onParticipantDisconnected);
    this.context.room.on(RoomEvent.ActiveSpeakersChanged, this.onActiveSpeakersChanged);
    this.context.room.on(RoomEvent.EncryptionError, this.onEncryptionError);
    this.context.room.on(RoomEvent.Disconnected, this.onDisconnected);
    const existing = [...this.caller.trackPublications.values()].find((publication) => publication.source === TrackSource.SOURCE_MICROPHONE)?.track;
    if (existing instanceof RemoteAudioTrack) this.attachInput(existing);
  }

  onParticipantAudio(handler: (frame: RuntimeAudioFrame) => void | Promise<void>): void {
    this.audioHandler = handler;
    this.startPump();
  }
  onParticipantSpeechStart(handler: () => void | Promise<void>): void { this.speechHandler = handler; }
  callerIdentity(): string {
    return this.caller.identity;
  }

  onOtherParticipantLeft(handler: (identity: string) => void | Promise<void>): void {
    this.otherLeftHandler = handler;
  }

  onParticipantLeft(handler: () => void | Promise<void>): void {
    this.leftHandler = handler;
    if (this.callerAlreadyLeft) void Promise.resolve(handler()).catch((error) => this.emitError(error));
  }
  onError(handler: (error: Error) => void | Promise<void>): void {
    this.errorHandler = handler;
    if (this.pendingError) {
      const pending = this.pendingError;
      this.pendingError = null;
      void Promise.resolve(handler(pending)).catch(() => undefined);
    }
  }

  async publishAudio(frame: RuntimeAudioFrame, signal: AbortSignal): Promise<void> {
    if (this.closed || signal.aborted) throw new DOMException("Runtime audio output aborted.", "AbortError");
    if (frame.sampleRateHz !== OUTPUT_SAMPLE_RATE || frame.channels !== 1 || frame.data.byteLength % 2 !== 0) {
      throw new Error("Realtime output requires 24 kHz mono PCM16 audio.");
    }
    const copied = frame.data.slice();
    const samples = new Int16Array(copied.buffer, copied.byteOffset, copied.byteLength / 2);
    await this.source.captureFrame(new AudioFrame(samples, OUTPUT_SAMPLE_RATE, 1, samples.length));
  }

  async clearPublishedAudio(): Promise<void> { this.playout.clear(); }

  async publishDtmf(digit: string): Promise<void> {
    const code = DTMF_EVENT_CODES[digit];
    if (this.closed || code === undefined || !this.context.room.localParticipant) {
      throw new Error("Keypad tone could not be sent.");
    }
    // LiveKit SIP turns this into an RTP telephone-event on the caller's leg.
    await this.context.room.localParticipant.publishDtmf(code, digit);
  }

  async awaitPlayout(signal: AbortSignal): Promise<"played" | "cleared"> {
    if (this.closed) return "cleared";
    return this.playout.awaitPlayout(signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.context.room.off(RoomEvent.TrackSubscribed, this.onTrackSubscribed);
    this.context.room.off(RoomEvent.ParticipantDisconnected, this.onParticipantDisconnected);
    this.context.room.off(RoomEvent.ActiveSpeakersChanged, this.onActiveSpeakersChanged);
    this.context.room.off(RoomEvent.EncryptionError, this.onEncryptionError);
    this.context.room.off(RoomEvent.Disconnected, this.onDisconnected);
    await this.inputReader?.cancel().catch(() => undefined);
    this.inputReader = null;
    await this.outputTrack.close(true).catch(() => undefined);
  }

  private readonly onTrackSubscribed = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant): void => {
    if (participant.identity === this.caller.identity && publication.source === TrackSource.SOURCE_MICROPHONE && track instanceof RemoteAudioTrack) {
      this.attachInput(track);
    }
  };

  private readonly onParticipantDisconnected = (participant: RemoteParticipant): void => {
    if (participant.identity === this.caller.identity) {
      this.callerAlreadyLeft = true;
      void Promise.resolve(this.leftHandler()).catch((error) => this.emitError(error));
      return;
    }
    void Promise.resolve(this.otherLeftHandler(participant.identity)).catch((error) => this.emitError(error));
  };

  private readonly onActiveSpeakersChanged = (speakers: Array<{ identity: string }>): void => {
    const speaking = speakers.some((participant) => participant.identity === this.caller.identity);
    if (speaking && !this.callerSpeaking) void Promise.resolve(this.speechHandler()).catch((error) => this.emitError(error));
    this.callerSpeaking = speaking;
  };

  private readonly onEncryptionError = (error: Error): void => { this.emitError(error); };
  private readonly onDisconnected = (): void => {
    if (!this.closed) this.emitError(new Error("Runtime realtime room disconnected unexpectedly."));
  };

  private attachInput(track: RemoteAudioTrack): void {
    if (this.inputReader || this.closed) return;
    this.inputReader = new AudioStream(track, { sampleRate: 16_000, numChannels: 1, frameSizeMs: 20 }).getReader();
    this.startPump();
  }

  private startPump(): void {
    if (this.pumpStarted || !this.inputReader || this.closed || this.audioHandler === NOOP_AUDIO_HANDLER) return;
    this.pumpStarted = true;
    void this.pumpInput();
  }

  private async pumpInput(): Promise<void> {
    const reader = this.inputReader;
    if (!reader) return;
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        const bytes = new Uint8Array(value.data.buffer, value.data.byteOffset, value.data.byteLength).slice();
        await this.audioHandler({ data: bytes, sampleRateHz: value.sampleRate, channels: value.channels === 2 ? 2 : 1 });
      }
    } catch (error) {
      if (!this.closed) this.emitError(error);
    } finally {
      if (this.inputReader === reader) {
        this.inputReader = null;
        this.pumpStarted = false;
      }
    }
  }

  private emitError(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error("Runtime realtime adapter failed.");
    if (this.errorHandler === NOOP_ERROR_HANDLER) {
      this.pendingError = normalized;
      return;
    }
    void Promise.resolve(this.errorHandler(normalized)).catch(() => undefined);
  }
}

const NOOP_AUDIO_HANDLER = (_frame: RuntimeAudioFrame): void => undefined;
const NOOP_ERROR_HANDLER = (_error: Error): void => undefined;
