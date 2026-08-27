import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type {
  ModelAdapter, RealtimeAdapter, RealtimeSession, RuntimeConversationMessage, RuntimeModelResponse,
  RuntimeTranscript, TranscriberAdapter, TranscriberSession, VoiceAdapter,
} from "./runtime-adapters.js";
import { buildRuntimeToolSet, type RuntimeToolSet } from "./runtime-tools.js";

export type AdmittedAssistantRuntime = {
  /** Carried so the worker can resolve org-scoped Tools without a second lookup. */
  orgId: string;
  callId: string;
  sessionId: string;
  assistantVersionId: string;
  snapshot: AssistantVersionSnapshot;
};

export type RuntimeSessionEnd = {
  reason: "participant_left" | "stopped" | "failed" | "max_duration" | "silence_timeout" | "assistant_ended";
  error?: Error;
};

type SessionState = "new" | "starting" | "running" | "stopping" | "stopped";
const MAX_MODEL_RESPONSE_CHARACTERS = 250_000;
/**
 * How many model round trips one caller turn may take.
 *
 * A model that answers every tool result with another tool call would otherwise hold the turn
 * open forever, burning provider spend while the caller hears nothing.
 */
const MAX_TOOL_ITERATIONS = 8;
const MAX_AUDIO_FRAME_BYTES = 1_048_576;

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Provider-neutral execution of one admitted, immutable Assistant version.
 *
 * Provider callbacks may be concurrent. Final transcripts are serialized through `inputTail`,
 * while speech-start and interim-transcript signals interrupt output immediately. The session
 * owns every adapter resource it opens and converges every exit path through one cleanup promise.
 */
export class RuntimeSession {
  private state: SessionState = "new";
  private realtime: RealtimeSession | null = null;
  private transcriber: TranscriberSession | null = null;
  private readonly messages: RuntimeConversationMessage[] = [];
  private inputTail: Promise<void> = Promise.resolve();
  private response: AbortController | null = null;
  private startup: AbortController | null = null;
  private opening: Promise<PromiseSettledResult<unknown>[]> | null = null;
  private ending: Promise<void> | null = null;
  private maxDurationTimer: NodeJS.Timeout | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private readonly endPromise: Promise<RuntimeSessionEnd>;
  private resolveEnd!: (result: RuntimeSessionEnd) => void;
  private readonly tools: RuntimeToolSet;

  constructor(
    private readonly admission: AdmittedAssistantRuntime,
    private readonly adapters: { realtime: RealtimeAdapter; transcriber: TranscriberAdapter; model: ModelAdapter; voice: VoiceAdapter },
    /**
     * The executable tool set. Supplied by the worker after admission is rechecked; omitted,
     * the session runs with the inline tools alone.
     */
    tools?: RuntimeToolSet,
  ) {
    this.endPromise = new Promise((resolve) => { this.resolveEnd = resolve; });
    // Built once from the admitted version, so the advertised set cannot drift mid-call.
    this.tools = tools ?? buildRuntimeToolSet(admission.snapshot);
  }

  history(): readonly RuntimeConversationMessage[] {
    return this.messages.map((message) => ({ ...message }));
  }

  async start(): Promise<void> {
    if (this.state !== "new") throw new Error("Runtime session can only be started once.");
    this.state = "starting";
    this.startup = new AbortController();
    const { snapshot } = this.admission;

    const realtimeOpen = this.adapters.realtime
      .open({ sessionId: this.admission.sessionId, callId: this.admission.callId }, this.startup.signal)
      .then((session) => { this.realtime = session; return session; });
    const transcriberOpen = this.adapters.transcriber.open({
      sessionId: this.admission.sessionId,
      model: snapshot.transcriber.model,
      language: snapshot.transcriber.language,
    }, this.startup.signal).then((session) => { this.transcriber = session; return session; });

    this.opening = Promise.allSettled([realtimeOpen, transcriberOpen]);
    const results = await this.opening;
    // A concurrent stop owns the terminal outcome even if an adapter ignored abort and later
    // rejected for another reason. Cleanup observes all resources through the fields above.
    if (this.state !== "starting") return;
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) {
      const error = failure.reason instanceof Error ? failure.reason : new Error("A runtime adapter failed to open.");
      if (this.state === "starting") await this.finish("failed", error);
      if (!isAbort(error)) throw error;
      return;
    }
    this.state = "running";
    this.startup = null;

    this.realtime!.onParticipantAudio((frame) => this.forwardAudio(frame));
    this.realtime!.onParticipantSpeechStart(() => this.handleSpeechStart());
    this.realtime!.onParticipantLeft(() => this.finish("participant_left"));
    this.realtime!.onError((error) => this.handleAdapterFailure(error));
    this.transcriber!.onTranscript((transcript) => this.acceptTranscript(transcript));
    this.transcriber!.onSpeechStart(() => this.handleSpeechStart());
    this.transcriber!.onError((error) => this.handleAdapterFailure(error));
    this.armMaxDuration();
    this.armSilenceTimeout();

    try {
      if (snapshot.model.firstMessageMode === "assistant-speaks-first" && snapshot.model.firstMessage.trim()) {
        await this.respond(snapshot.model.firstMessage, true);
      } else if (snapshot.model.firstMessageMode === "assistant-speaks-first-with-model-generated-message") {
        await this.generateAndSpeak();
      }
    } catch (error) {
      if (!isAbort(error) && this.state === "running") {
        await this.finish("failed", error instanceof Error ? error : new Error("Initial runtime turn failed."));
        throw error;
      }
    }
  }

  waitForEnd(): Promise<RuntimeSessionEnd> { return this.endPromise; }

  async stop(): Promise<void> { await this.finish("stopped"); }

  private async handleAdapterFailure(error: Error): Promise<void> {
    if (this.state !== "running") return;
    await this.finish("failed", error);
  }

  private async handleSpeechStart(): Promise<void> {
    if (this.state !== "running") return;
    await this.interrupt();
    this.armSilenceTimeout();
  }

  private async forwardAudio(frame: Parameters<TranscriberSession["send"]>[0]): Promise<void> {
    if (this.state !== "running" || !this.transcriber) return;
    // Deliberately does NOT touch the silence deadline. A live WebRTC microphone publishes
    // frames continuously -- silence included -- so resetting here reset it every few
    // milliseconds for the whole call, and `silenceTimeoutSeconds` could never fire in the
    // one case it exists for: a caller who stops talking but leaves the tab open. Silence is
    // the absence of SPEECH, which is what the VAD and transcript signals report.
    try {
      await this.transcriber.send(frame);
    } catch (error) {
      if (this.state === "running") {
        await this.finish("failed", error instanceof Error ? error : new Error("Transcriber audio input failed."));
      }
    }
  }

  private async acceptTranscript(transcript: RuntimeTranscript): Promise<void> {
    if (this.state !== "running" || !transcript.text.trim()) return;
    // Any transcript with words in it means the caller is speaking, so it holds the silence
    // deadline open -- interim ones included, since a long utterance can outlast the window
    // before it is finalized.
    this.armSilenceTimeout();
    // Partial transcripts are a provider-independent barge-in signal, but only final
    // transcripts enter history and own a conversational turn.
    await this.interrupt();
    if (!transcript.isFinal) return;
    const text = transcript.text.trim();
    const work = this.inputTail.then(async () => {
      if (this.state !== "running") return;
      this.messages.push({ role: "user", content: text });
      await this.generateAndSpeak();
    });
    this.inputTail = work.catch(async (error) => {
      if (!isAbort(error) && this.state === "running") {
        await this.finish("failed", error instanceof Error ? error : new Error("Runtime turn failed."));
      }
    });
    // Provider event emitters must never inherit a rejected callback promise. `inputTail` has
    // already converted the failure into the session's single terminal outcome.
    return this.inputTail;
  }

  /**
   * One caller turn: model, then any tools it asked for, then speech.
   *
   * The loop exists because a tool result is not an answer -- the model has to see it and
   * decide what to say. It is bounded, and every iteration re-checks abort so a barge-in
   * mid-tool stops the turn instead of speaking a reply to something the caller abandoned.
   */
  private async generateAndSpeak(): Promise<void> {
    if (this.state !== "running") return;
    const { model } = this.admission.snapshot;
    const controller = await this.beginResponse();
    try {
      await this.runTurn(controller);
    } finally {
      // The turn owns this controller from first model call to last spoken word, so it is
      // released here rather than by whichever `respond` happened to run last.
      if (this.response === controller) {
        this.response = null;
        if (this.state === "running") this.armSilenceTimeout();
      }
    }
  }

  private async runTurn(controller: AbortController): Promise<void> {
    const { model } = this.admission.snapshot;

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration += 1) {
      let response: RuntimeModelResponse;
      try {
        response = await this.adapters.model.generate({
          systemPrompt: model.systemPrompt,
          messages: this.history(),
          model: model.model,
          temperature: model.temperature,
          ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
          ...(this.tools.definitions.length ? { tools: this.tools.definitions } : {}),
        }, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      }
      // An adapter may resolve after abort. Never allow that stale result into TTS or history.
      if (controller.signal.aborted || this.state !== "running") return;

      const text = response.text.trim();
      if (text.length > MAX_MODEL_RESPONSE_CHARACTERS) {
        throw new Error("Model response exceeds the runtime safety limit.");
      }

      if (response.toolCalls.length === 0) {
        if (!text) throw new Error("Model returned an empty response for an executable turn.");
        await this.respond(text, true, controller);
        return;
      }

      // Recorded before the tools run, so a failure part-way through still leaves the model
      // able to see what it had asked for.
      this.messages.push({ role: "assistant", content: text, toolCalls: response.toolCalls });

      let endsCall = false;
      for (const call of response.toolCalls) {
        const outcome = await this.tools.execute(call);
        if (controller.signal.aborted || this.state !== "running") return;
        this.messages.push({
          role: "tool",
          toolCallId: call.callId,
          content: outcome.output,
          ...(outcome.isError ? { isError: true } : {}),
        });
        endsCall = endsCall || outcome.endsCall === true;
      }

      // Whatever the model said alongside the calls is spoken now -- a farewell before an
      // endCall, or a holding line before a lookup. `record` is false because the assistant
      // turn is already in history above, carrying its tool calls with it.
      if (text) await this.respond(text, false, controller);
      if (controller.signal.aborted || this.state !== "running") return;
      if (endsCall) {
        await this.finish("assistant_ended");
        return;
      }
    }

    throw new Error("Model exceeded the runtime tool-call limit for a single turn.");
  }

  private async respond(text: string, record: boolean, existing?: AbortController): Promise<void> {
    const normalized = text.trim();
    if (!normalized || this.state !== "running") return;
    // A caller-supplied controller belongs to a turn that is still in progress. Clearing it
    // here would leave `this.response` empty while the turn continues, and barge-in reads
    // exactly that field -- so an interrupted caller would be talked over by the rest of the
    // turn. Only a controller this method created is cleared by this method.
    const controller = existing ?? await this.beginResponse();
    const owned = existing === undefined;
    const { voice } = this.admission.snapshot;
    let audioFrames = 0;
    try {
      for await (const frame of this.adapters.voice.synthesize({
        text: normalized,
        voiceId: voice.voiceId,
        ...(voice.model === undefined ? {} : { model: voice.model }),
        ...(voice.speed === undefined ? {} : { speed: voice.speed }),
      }, controller.signal)) {
        if (controller.signal.aborted || this.state !== "running") return;
        if (
          frame.data.byteLength === 0
          || frame.data.byteLength > MAX_AUDIO_FRAME_BYTES
          || !Number.isInteger(frame.sampleRateHz)
          || frame.sampleRateHz < 8_000
          || frame.sampleRateHz > 192_000
          || (frame.channels !== 1 && frame.channels !== 2)
        ) {
          throw new Error("Voice adapter emitted an invalid runtime audio frame.");
        }
        await this.realtime!.publishAudio(frame, controller.signal);
        audioFrames += 1;
      }
      if (!controller.signal.aborted && this.state === "running" && audioFrames === 0) {
        throw new Error("Voice adapter completed without emitting audio.");
      }
      if (!controller.signal.aborted && this.state === "running" && record) {
        this.messages.push({ role: "assistant", content: normalized });
      }
    } catch (error) {
      // Some SDKs reject with provider-specific errors instead of AbortError after cancellation.
      // The controller, not an SDK error class, is authoritative for local interruption intent.
      if (!controller.signal.aborted) throw error;
    } finally {
      if (owned && this.response === controller) {
        this.response = null;
        if (this.state === "running") this.armSilenceTimeout();
      }
    }
  }

  private async beginResponse(): Promise<AbortController> {
    await this.interrupt();
    this.clearSilenceTimer();
    const controller = new AbortController();
    this.response = controller;
    return controller;
  }

  private async interrupt(): Promise<void> {
    const active = this.response;
    if (!active) return;
    active.abort();
    if (this.response === active) this.response = null;
    try {
      await this.realtime?.clearPublishedAudio();
    } catch {
      // Local generation is already authoritatively aborted. Provider health/status owns
      // surfacing transport failure; clearing must never create an unhandled task.
    }
  }

  private armMaxDuration(): void {
    this.maxDurationTimer = setTimeout(() => { void this.finish("max_duration"); }, this.admission.snapshot.advanced.maxDurationSeconds * 1_000);
    this.maxDurationTimer.unref?.();
  }

  private armSilenceTimeout(): void {
    this.clearSilenceTimer();
    this.silenceTimer = setTimeout(() => { void this.finish("silence_timeout"); }, this.admission.snapshot.advanced.silenceTimeoutSeconds * 1_000);
    this.silenceTimer.unref?.();
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private async finish(reason: RuntimeSessionEnd["reason"], error?: Error): Promise<void> {
    if (this.ending) return this.ending;
    if (this.state === "stopped") return;
    this.state = "stopping";
    this.startup?.abort();
    if (this.maxDurationTimer) clearTimeout(this.maxDurationTimer);
    this.maxDurationTimer = null;
    this.clearSilenceTimer();

    this.ending = (async () => {
      await this.interrupt();
      // If stop raced startup, wait for abort-aware opens to settle so every resource that did
      // open is visible and closed exactly once.
      await this.opening;
      await Promise.allSettled([this.transcriber?.close(), this.realtime?.close()]);
      this.state = "stopped";
      this.resolveEnd({ reason, ...(error ? { error } : {}) });
    })();
    return this.ending;
  }
}
