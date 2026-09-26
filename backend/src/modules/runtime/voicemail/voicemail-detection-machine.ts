import type { AudioEvidence } from "./audio-evidence.js";
import { transcriptSignals, type TranscriptSignal } from "./transcript-evidence.js";

/**
 * The decision half of voicemail detection: evidence in, one deterministic course of action out.
 *
 *   MONITORING ──human──► HUMAN (conversation continues)
 *       │  └──screening / phone menu──► CONTINUE (conversation continues, verdict unknown)
 *       ├──suspected──► MACHINE_SUSPECTED (Assistant held) ──human──► HUMAN
 *       └──confirmed──► AWAITING_CUE ──beep | end-of-greeting silence | beepMaxWait──► LEAVING
 *                          │                 └──human──► HUMAN
 *                          └──no message / mailbox full──► ENDING
 *   LEAVING ──delivered──► ENDING        LEAVING ──human──► HUMAN
 *   exhausted checkpoints ──► CONTINUE (unknown is never a reason to hang up)
 *
 * Each distinct signal counts once, however often it is reported, so duplicated transcript or
 * audio events cannot tip a decision; events after a terminal state are ignored. Nothing here
 * reads a clock: every input carries its time in milliseconds since the call was answered.
 */

export type VoicemailDetectionMode = "audio" | "transcript";

export type VoicemailDetectionPlan = {
  readonly mode: VoicemailDetectionMode;
  /** First classification checkpoint, then one every `frequencyMs`, `maxRetries` in all. */
  readonly startAtMs: number;
  readonly frequencyMs: number;
  readonly maxRetries: number;
  /** Longest wait (from answer) for a recording cue before the message is left anyway. */
  readonly beepMaxWaitMs: number;
  /** Whether there is a voicemail message to leave; without one a mailbox is simply hung up on. */
  readonly hasMessage: boolean;
};

export type VoicemailDetectionState =
  | "monitoring" | "machine_suspected" | "awaiting_cue" | "leaving"
  | "human" | "continue" | "ending" | "cancelled";

export type VoicemailVerdictReason =
  | "transcript_phrase" | "beep" | "greeting_length" | "model" | "human_speech"
  | "call_screening" | "ivr_menu" | "checkpoints_exhausted";

export type VoicemailDecision = {
  readonly answerKind: "human" | "machine" | "unknown";
  readonly reason: VoicemailVerdictReason;
  /** 0..1, from the strength of the evidence that decided it. */
  readonly confidence: number;
  readonly decidedAtMs: number;
};

export type VoicemailEndOutcome = "voicemail_left" | "no_message" | "mailbox_full" | "delivery_failed";

/** What told the detector the mailbox was recording. */
export type VoicemailDeliveryCue = "beep" | "silence" | "timeout" | "immediate";

export type VoicemailCommand =
  /** Stop the Assistant speaking (and interrupt it if it is): it may be talking to a mailbox. */
  | { readonly type: "hold_assistant" }
  /** Let the Assistant speak again; a hold turned out to be unwarranted. */
  | { readonly type: "release_assistant" }
  /** Ask the model classifier for a verdict on what has been said so far. */
  | { readonly type: "classify"; readonly transcript: string; readonly checkpoint: number }
  /** Leave the voicemail message now. */
  | { readonly type: "deliver_voicemail"; readonly cue: VoicemailDeliveryCue }
  /** Stop leaving the message: a person picked up. */
  | { readonly type: "abort_delivery" }
  /** End the call with this outcome. */
  | { readonly type: "end_call"; readonly outcome: VoicemailEndOutcome }
  /** Detection is over; the conversation proceeds normally. */
  | { readonly type: "resume_conversation" };

export type ModelVerdict = { readonly verdict: "human" | "machine" | "unknown"; readonly confidence: number };

type MachineSignal = "beep" | "machine_phrase" | "mailbox_full" | "greeting_length" | "model";
type HumanSignal = "human_interaction" | "human_greeting_then_pause" | "model";

const MACHINE_WEIGHT: Readonly<Record<MachineSignal, number>> = {
  // A beep alone only raises suspicion: a hummed note can look like one. It confirms a mailbox
  // together with a greeting phrase, a long greeting or the model -- the classic greeting-then-
  // tone shape -- and on its own leaves the Assistant held until the checkpoints run out.
  beep: 2, mailbox_full: 3, machine_phrase: 2, model: 2, greeting_length: 1,
};
const HUMAN_WEIGHT: Readonly<Record<HumanSignal, number>> = {
  human_interaction: 3, human_greeting_then_pause: 3, model: 2,
};
/** A person who says "hello" and then waits for an answer leaves at least this much silence. */
const HUMAN_PAUSE_MS = 1_200;
/** People rarely speak this long, uninterrupted, on picking up; greetings do. */
const GREETING_LENGTH_MS = 4_500;
/** Quiet after a confirmed greeting that means the mailbox is now recording. */
const END_OF_GREETING_SILENCE_MS = 1_500;
/** Model verdicts below this confidence are not evidence. */
const MODEL_CONFIDENCE = 0.75;

export class VoicemailDetectionMachine {
  private stateValue: VoicemailDetectionState = "monitoring";
  private readonly machine = new Set<MachineSignal>();
  private readonly human = new Set<HumanSignal>();
  private readonly transcript: string[] = [];
  private decisionValue: VoicemailDecision | null = null;
  private mailboxFull = false;
  private beepObservedValue = false;
  private soundOpenSinceMs: number | null = null;
  private lastSoundEndMs: number | null = null;
  private pendingHumanGreetingAtMs: number | null = null;
  private nextCheckpoint = 0;
  /** Transcript segments the model has already been asked about; unchanged words are never re-billed. */
  private classifiedSegments = 0;
  private suspectedReason: VoicemailVerdictReason | null = null;

  constructor(private readonly plan: VoicemailDetectionPlan) {}

  get state(): VoicemailDetectionState { return this.stateValue; }
  get decision(): VoicemailDecision | null { return this.decisionValue; }
  get beepObserved(): boolean { return this.beepObservedValue; }
  get terminal(): boolean {
    return this.stateValue === "human" || this.stateValue === "continue"
      || this.stateValue === "ending" || this.stateValue === "cancelled";
  }

  audio(evidence: AudioEvidence): VoicemailCommand[] {
    if (this.terminal) return [];
    const commands: VoicemailCommand[] = [];
    if (evidence.kind === "sound_start") {
      this.soundOpenSinceMs = evidence.atMs;
      if (this.stateValue === "monitoring" || this.stateValue === "machine_suspected") {
        // Speaking again before the pause elapsed: the opener was not a person waiting.
        this.pendingHumanGreetingAtMs = null;
      }
    } else if (evidence.kind === "sound_end") {
      this.soundOpenSinceMs = null;
      this.lastSoundEndMs = evidence.atMs;
      if (this.plan.mode === "audio" && evidence.durationMs >= GREETING_LENGTH_MS) {
        commands.push(...this.addMachine("greeting_length", evidence.atMs));
      }
    } else if (evidence.kind === "beep" && this.plan.mode === "audio") {
      this.beepObservedValue = true;
      commands.push(...this.addMachine("beep", evidence.atMs));
      if (this.stateValue === "awaiting_cue") commands.push(...this.deliver("beep"));
    }
    return commands;
  }

  finalTranscript(text: string, atMs: number): VoicemailCommand[] {
    if (this.terminal || text.trim() === "") return [];
    const { signals } = transcriptSignals(text);
    this.transcript.push(text.trim());
    const commands: VoicemailCommand[] = [];
    for (const signal of signals) commands.push(...this.signal(signal, atMs));
    if (this.terminal) return commands;
    if (signals.includes("human_greeting")) this.pendingHumanGreetingAtMs = atMs;
    return commands;
  }

  modelVerdict(verdict: ModelVerdict, atMs: number): VoicemailCommand[] {
    if (this.terminal || verdict.confidence < MODEL_CONFIDENCE) return [];
    if (verdict.verdict === "machine") return this.addMachine("model", atMs);
    if (verdict.verdict === "human") return this.addHuman("model", atMs);
    return [];
  }

  /** Advance time: checkpoints, pauses, silence cues and the recording-cue deadline. */
  tick(nowMs: number): VoicemailCommand[] {
    if (this.terminal) return [];
    const commands: VoicemailCommand[] = [];

    if (this.pendingHumanGreetingAtMs !== null && this.soundOpenSinceMs === null
      && nowMs - Math.max(this.pendingHumanGreetingAtMs, this.lastSoundEndMs ?? 0) >= HUMAN_PAUSE_MS) {
      this.pendingHumanGreetingAtMs = null;
      commands.push(...this.addHuman("human_greeting_then_pause", nowMs));
      if (this.terminal) return commands;
    }

    if (this.stateValue === "monitoring" || this.stateValue === "machine_suspected") {
      while (this.nextCheckpoint < this.plan.maxRetries
        && nowMs >= this.plan.startAtMs + this.nextCheckpoint * this.plan.frequencyMs) {
        const checkpoint = this.nextCheckpoint;
        this.nextCheckpoint += 1;
        if (this.transcript.length > this.classifiedSegments) {
          this.classifiedSegments = this.transcript.length;
          commands.push({ type: "classify", transcript: this.transcript.join(" "), checkpoint });
        }
      }
      const exhaustedAt = this.plan.startAtMs + this.plan.maxRetries * this.plan.frequencyMs;
      if (this.nextCheckpoint >= this.plan.maxRetries && nowMs >= exhaustedAt) {
        commands.push(...this.conclude("continue", {
          answerKind: "unknown", reason: "checkpoints_exhausted", confidence: 0, decidedAtMs: nowMs,
        }));
      }
      return commands;
    }

    if (this.stateValue === "awaiting_cue") {
      const quietFor = this.soundOpenSinceMs === null && this.lastSoundEndMs !== null ? nowMs - this.lastSoundEndMs : 0;
      if (quietFor >= END_OF_GREETING_SILENCE_MS) return [...commands, ...this.deliver("silence")];
      if (nowMs >= this.plan.beepMaxWaitMs) return [...commands, ...this.deliver("timeout")];
    }
    return commands;
  }

  /** The message was left in full. */
  delivered(): VoicemailCommand[] {
    if (this.stateValue !== "leaving") return [];
    return this.end("voicemail_left");
  }

  /** The message could not be left (synthesis or media failure). The mailbox is not retried. */
  deliveryFailed(): VoicemailCommand[] {
    if (this.stateValue !== "leaving") return [];
    return this.end("delivery_failed");
  }

  /** The call ended or the runtime lost ownership; nothing further may be commanded. */
  cancel(): void {
    if (!this.terminal) this.stateValue = "cancelled";
  }

  // ---------------------------------------------------------------------------------------------

  private signal(signal: TranscriptSignal, atMs: number): VoicemailCommand[] {
    switch (signal) {
      case "machine_phrase": return this.addMachine("machine_phrase", atMs);
      case "mailbox_full":
        this.mailboxFull = true;
        return this.addMachine("mailbox_full", atMs);
      case "human_interaction": return this.addHuman("human_interaction", atMs);
      case "call_screening":
      case "ivr_menu":
        // Neither is a mailbox, and the right response to both is to talk: a screener asks who
        // is calling, and a menu can be navigated. Only before a mailbox has been confirmed.
        if (this.stateValue !== "monitoring" && this.stateValue !== "machine_suspected") return [];
        return this.conclude("continue", {
          answerKind: "unknown",
          reason: signal === "call_screening" ? "call_screening" : "ivr_menu",
          confidence: 0.8,
          decidedAtMs: atMs,
        });
      case "human_greeting": return [];
    }
  }

  private addMachine(signal: MachineSignal, atMs: number): VoicemailCommand[] {
    if (this.terminal || this.machine.has(signal)) return [];
    this.machine.add(signal);
    const reason: VoicemailVerdictReason = signal === "beep" ? "beep"
      : signal === "greeting_length" ? "greeting_length"
        : signal === "model" ? "model" : "transcript_phrase";
    return this.evaluate(atMs, reason);
  }

  private addHuman(signal: HumanSignal, atMs: number): VoicemailCommand[] {
    if (this.terminal || this.human.has(signal)) return [];
    this.human.add(signal);
    return this.evaluate(atMs, signal === "model" ? "model" : "human_speech");
  }

  private scores(): { machine: number; human: number } {
    let machine = 0;
    let human = 0;
    for (const signal of this.machine) machine += MACHINE_WEIGHT[signal];
    for (const signal of this.human) human += HUMAN_WEIGHT[signal];
    return { machine, human };
  }

  private evaluate(atMs: number, reason: VoicemailVerdictReason): VoicemailCommand[] {
    const { machine, human } = this.scores();
    const commands: VoicemailCommand[] = [];

    // A live person always wins while the message has not been left: talking over someone is
    // the one mistake this subsystem must not make. Once a mailbox is suspected, only an
    // interactive reply ("hello?", "who is this") -- which no recorded greeting produces as a
    // whole utterance -- counts as that person; before then, the stronger side decides.
    const onMachinePath = this.stateValue === "machine_suspected" || this.stateValue === "awaiting_cue"
      || this.stateValue === "leaving";
    const personPresent = onMachinePath
      ? this.human.has("human_interaction")
      : human >= 3 && human > machine;
    if (personPresent) {
      if (this.stateValue === "leaving") commands.push({ type: "abort_delivery" });
      return [...commands, ...this.conclude("human", {
        answerKind: "human", reason, confidence: Math.min(1, human / 5), decidedAtMs: atMs,
      })];
    }
    if (this.stateValue === "leaving" || this.stateValue === "awaiting_cue") return commands;

    if (machine >= 3 && machine >= human + 2) {
      this.decisionValue = {
        answerKind: "machine",
        reason: this.suspectedReason ?? reason,
        confidence: Math.min(1, machine / 5),
        decidedAtMs: atMs,
      };
      if (this.stateValue === "monitoring") commands.push({ type: "hold_assistant" });
      if (this.mailboxFull) return [...commands, ...this.end("mailbox_full")];
      if (!this.plan.hasMessage) return [...commands, ...this.end("no_message")];
      this.stateValue = "awaiting_cue";
      if (this.beepObservedValue) return [...commands, ...this.deliver("beep")];
      if (this.plan.beepMaxWaitMs === 0) return [...commands, ...this.deliver("immediate")];
      return commands;
    }
    if (machine >= 2 && this.stateValue === "monitoring") {
      this.stateValue = "machine_suspected";
      this.suspectedReason = reason;
      commands.push({ type: "hold_assistant" });
    }
    return commands;
  }

  private deliver(cue: "beep" | "silence" | "timeout" | "immediate"): VoicemailCommand[] {
    if (this.stateValue !== "awaiting_cue") return [];
    this.stateValue = "leaving";
    return [{ type: "deliver_voicemail", cue }];
  }

  private end(outcome: VoicemailEndOutcome): VoicemailCommand[] {
    this.stateValue = "ending";
    return [{ type: "end_call", outcome }];
  }

  private conclude(state: "human" | "continue", decision: VoicemailDecision): VoicemailCommand[] {
    const held = this.stateValue === "machine_suspected" || this.stateValue === "awaiting_cue"
      || this.stateValue === "leaving";
    this.stateValue = state;
    this.decisionValue = decision;
    return [...(held ? [{ type: "release_assistant" } as const] : []), { type: "resume_conversation" }];
  }
}
