import type { RuntimeAudioFrame } from "../runtime-adapters.js";
import { AudioEvidenceAnalyser, toAnalysisSamples } from "./audio-evidence.js";
import {
  VoicemailDetectionMachine,
  type ModelVerdict,
  type VoicemailCommand,
  type VoicemailDecision,
  type VoicemailDeliveryCue,
  type VoicemailDetectionPlan,
  type VoicemailEndOutcome,
} from "./voicemail-detection-machine.js";

/**
 * What the runtime lends the detector. Narrow on purpose: the detector decides, the runtime
 * acts, and neither reaches into the other.
 */
export interface VoicemailDetectionHost {
  /** Stop the Assistant speaking now, and refuse new replies until released. */
  hold(): Promise<void>;
  /** Allow replies again. */
  release(): void;
  /** Detection has concluded without a mailbox; answer whatever was said while held. */
  resume(): Promise<void>;
  /** Leave the voicemail message. Resolves when it has been fully left, failed, or aborted. */
  deliver(cue: VoicemailDeliveryCue): Promise<"left" | "failed" | "aborted">;
  /** Stop leaving the message: a person picked up. */
  abortDelivery(): Promise<void>;
  /** End the call; the voicemail flow is over. */
  endCall(): Promise<void>;
  /** One bounded model classification, or undefined where none is available. */
  classify?(transcript: string, signal: AbortSignal): Promise<ModelVerdict>;
  /** Persist the durable result. Failures are the host's to report, never the detector's. */
  record(report: VoicemailDetectionOutcome): Promise<void>;
  /** Milliseconds since the call was answered. */
  nowMs(): number;
}

export type VoicemailDetectionOutcome = {
  readonly decision: VoicemailDecision;
  readonly beepObserved: boolean;
  readonly deliveryOutcome: VoicemailEndOutcome | null;
  readonly monitoringSeconds: number;
  readonly classifications: number;
};

const TICK_MS = 200;
const CLASSIFY_TIMEOUT_MS = 4_000;

/**
 * Runs one call's automatic voicemail detection: feeds audio and final transcripts to the
 * evidence machine, advances its clock, and carries out its commands in order.
 *
 * Commands are executed on one serial chain, so a hold is complete before a delivery that
 * follows it starts, and a verdict is recorded exactly once, whichever path concludes it.
 */
export class VoicemailDetectionController {
  private readonly machine: VoicemailDetectionMachine;
  private readonly analyser: AudioEvidenceAnalyser | null;
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private held = false;
  private recorded = false;
  private classifying: AbortController | null = null;
  private classifications = 0;
  private stoppedAtMs: number | null = null;

  constructor(private readonly plan: VoicemailDetectionPlan, private readonly host: VoicemailDetectionHost) {
    this.machine = new VoicemailDetectionMachine(plan);
    this.analyser = plan.mode === "audio" ? new AudioEvidenceAnalyser() : null;
  }

  /** Whether the Assistant's replies are currently held (a mailbox is suspected or confirmed). */
  get holding(): boolean { return this.held; }
  /** Whether detection is still deciding or acting. */
  get active(): boolean { return !this.machine.terminal; }

  start(): void {
    if (this.timer || this.machine.terminal) return;
    this.timer = setInterval(() => this.run(this.machine.tick(this.host.nowMs())), TICK_MS);
    this.timer.unref?.();
  }

  audio(frame: RuntimeAudioFrame): void {
    if (!this.analyser || this.machine.terminal) return;
    const atMs = this.host.nowMs();
    for (const evidence of this.analyser.push(toAnalysisSamples(frame.data, frame.sampleRateHz, frame.channels), atMs)) {
      this.run(this.machine.audio(evidence));
    }
  }

  /**
   * A final transcript. Applied SYNCHRONOUSLY, so the caller can ask `holding` straight after
   * and not start a reply to a mailbox greeting that has just been recognised.
   */
  finalTranscript(text: string): void {
    this.run(this.machine.finalTranscript(text, this.host.nowMs()));
  }

  /** The call ended, or this worker lost it. Nothing more is decided or done. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.classifying?.abort();
    this.stoppedAtMs ??= this.host.nowMs();
    this.machine.cancel();
  }

  /** Settle every queued command; for tests and orderly shutdown. */
  async idle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await current;
    } while (current !== this.chain);
  }

  private run(commands: VoicemailCommand[]): void {
    for (const command of commands) {
      // Flagged synchronously so `holding` answers truthfully before the chain gets to it.
      if (command.type === "hold_assistant") this.held = true;
      if (command.type === "release_assistant") this.held = false;
      if (command.type === "abort_delivery") {
        // Never queued: the delivery it stops is the chain step in progress, and queuing the
        // escape behind it would let a person hear the whole message before it was stopped.
        void this.host.abortDelivery().catch(() => undefined);
        continue;
      }
      this.chain = this.chain.then(() => this.execute(command)).catch(() => undefined);
    }
    if (this.machine.terminal && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async execute(command: VoicemailCommand): Promise<void> {
    switch (command.type) {
      case "hold_assistant":
        await this.host.hold();
        return;
      case "release_assistant":
        this.host.release();
        return;
      case "classify":
        this.startClassification(command.transcript);
        return;
      case "deliver_voicemail": {
        const result = await this.host.deliver(command.cue);
        if (result === "left") this.run(this.machine.delivered());
        else if (result === "failed") this.run(this.machine.deliveryFailed());
        return;
      }
      case "abort_delivery":
        // Carried out in `run`, immediately; never reaches the chain.
        return;
      case "end_call":
        await this.record(command.outcome);
        await this.host.endCall();
        return;
      case "resume_conversation":
        await this.record(null);
        await this.host.resume();
        return;
    }
  }

  /** Model classifications run beside the chain: evidence arriving meanwhile is not queued behind them. */
  private startClassification(transcript: string): void {
    if (!this.host.classify || this.classifying || this.machine.terminal) return;
    const controller = new AbortController();
    this.classifying = controller;
    this.classifications += 1;
    const timeout = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS);
    timeout.unref?.();
    void this.host.classify(transcript, controller.signal)
      .then((verdict) => {
        // A verdict that arrives after the timeout, or after the call concluded, is not evidence.
        if (!controller.signal.aborted) this.run(this.machine.modelVerdict(verdict, this.host.nowMs()));
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timeout);
        if (this.classifying === controller) this.classifying = null;
      });
  }

  private async record(deliveryOutcome: VoicemailEndOutcome | null): Promise<void> {
    const decision = this.machine.decision;
    if (this.recorded || !decision) return;
    this.recorded = true;
    await this.host.record({
      decision,
      beepObserved: this.machine.beepObserved,
      deliveryOutcome,
      monitoringSeconds: Math.max(0, (this.stoppedAtMs ?? this.host.nowMs()) / 1_000),
      classifications: this.classifications,
    }).catch(() => undefined);
  }
}

/** The Assistant's configured plan, normalised for the machine. */
export function voicemailDetectionPlanFrom(
  config: unknown,
  hasMessage: boolean,
): VoicemailDetectionPlan | null {
  if (!config || config === "off" || typeof config !== "object") return null;
  const plan = config as {
    detector?: string; type?: "audio" | "transcript"; beepMaxWaitSeconds?: number;
    backoff?: { startAtSeconds?: number; frequencySeconds?: number; maxRetries?: number };
  };
  // Only the runtime detector runs here; a carrier plan was refused at publish.
  if (plan.detector !== "runtime") return null;
  return {
    mode: plan.type ?? "audio",
    startAtMs: Math.round((plan.backoff?.startAtSeconds ?? 5) * 1_000),
    frequencyMs: Math.round((plan.backoff?.frequencySeconds ?? 5) * 1_000),
    maxRetries: plan.backoff?.maxRetries ?? 6,
    beepMaxWaitMs: Math.round((plan.beepMaxWaitSeconds ?? 30) * 1_000),
    hasMessage,
  };
}
