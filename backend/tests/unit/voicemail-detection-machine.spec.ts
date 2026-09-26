import { describe, expect, it } from "vitest";
import {
  VoicemailDetectionMachine,
  type VoicemailCommand,
  type VoicemailDetectionPlan,
} from "../../src/modules/runtime/voicemail/voicemail-detection-machine.js";
import { transcriptSignals } from "../../src/modules/runtime/voicemail/transcript-evidence.js";

const PLAN: VoicemailDetectionPlan = {
  mode: "audio", startAtMs: 5_000, frequencyMs: 5_000, maxRetries: 6, beepMaxWaitMs: 30_000, hasMessage: true,
};
const machineFor = (overrides: Partial<VoicemailDetectionPlan> = {}) => new VoicemailDetectionMachine({ ...PLAN, ...overrides });
const types = (commands: VoicemailCommand[]) => commands.map((command) => command.type);

describe("voicemail detection state machine", () => {
  it("confirms a classic greeting, waits for the beep, leaves the message and ends", () => {
    const machine = machineFor();
    const all: VoicemailCommand[] = [];
    all.push(...machine.audio({ kind: "sound_start", atMs: 400 }));
    all.push(...machine.finalTranscript("Hi, you've reached John. Please leave a message after the tone.", 3_000));
    expect(machine.state).toBe("machine_suspected");
    expect(types(all)).toEqual(["hold_assistant"]);
    all.push(...machine.audio({ kind: "sound_end", atMs: 5_200, durationMs: 4_800 }));
    expect(machine.state).toBe("awaiting_cue");
    expect(machine.decision).toMatchObject({ answerKind: "machine", reason: "transcript_phrase" });
    expect(machine.audio({ kind: "beep", atMs: 5_700, frequencyHz: 1_000, durationMs: 400 }))
      .toEqual([{ type: "deliver_voicemail", cue: "beep" }]);
    expect(machine.beepObserved).toBe(true);
    expect(machine.delivered()).toEqual([{ type: "end_call", outcome: "voicemail_left" }]);
    expect(machine.terminal).toBe(true);
  });

  it("recognises a person reacting to silence at once", () => {
    const machine = machineFor();
    expect(types(machine.finalTranscript("Hello?", 1_000))).toEqual(["resume_conversation"]);
    expect(machine.decision).toMatchObject({ answerKind: "human", reason: "human_speech" });
  });

  it("recognises a short opener followed by a person's pause", () => {
    const machine = machineFor();
    machine.audio({ kind: "sound_start", atMs: 300 });
    machine.finalTranscript("Hello, this is Maria", 900);
    machine.audio({ kind: "sound_end", atMs: 1_000, durationMs: 700 });
    expect(machine.tick(1_800)).toEqual([]);
    expect(types(machine.tick(2_300))).toEqual(["resume_conversation"]);
    expect(machine.decision?.answerKind).toBe("human");
  });

  it("does not hang up on a person whose words sound like a mailbox, and releases the hold when they react", () => {
    const machine = machineFor();
    expect(types(machine.finalTranscript("Hi, sorry, I only just got your voicemail", 1_500))).toEqual(["hold_assistant"]);
    expect(machine.state).toBe("machine_suspected");
    expect(types(machine.finalTranscript("Hello? Are you there", 4_000))).toEqual([]);
    expect(types(machine.finalTranscript("hello?", 5_000))).toEqual(["release_assistant", "resume_conversation"]);
    expect(machine.decision?.answerKind).toBe("human");
  });

  it("confirms a personalised greeting with no stock phrase from its length and the beep", () => {
    const machine = machineFor();
    machine.audio({ kind: "sound_start", atMs: 200 });
    machine.finalTranscript("It's Sam and Priya, we're probably out on the boat right now", 4_000);
    machine.audio({ kind: "sound_end", atMs: 5_400, durationMs: 5_200 });
    expect(machine.state).toBe("monitoring");
    expect(machine.audio({ kind: "beep", atMs: 5_900, frequencyHz: 850, durationMs: 350 }))
      .toEqual([{ type: "hold_assistant" }, { type: "deliver_voicemail", cue: "beep" }]);
  });

  it("does not take one beep-like note alone as a mailbox", () => {
    const machine = machineFor();
    expect(types(machine.audio({ kind: "beep", atMs: 800, frequencyHz: 440, durationMs: 200 }))).toEqual(["hold_assistant"]);
    // Nothing else arrives: the checkpoints run out and the conversation continues.
    expect(types(machine.tick(35_000))).toEqual(["release_assistant", "resume_conversation"]);
    expect(machine.decision).toMatchObject({ answerKind: "unknown", reason: "checkpoints_exhausted" });
  });

  it("talks to phone menus and call screeners rather than leaving a message", () => {
    const ivr = machineFor();
    expect(types(ivr.finalTranscript("Thank you for calling Acme. For sales, press one.", 2_000))).toEqual(["resume_conversation"]);
    expect(ivr.decision).toMatchObject({ answerKind: "unknown", reason: "ivr_menu" });
    const screener = machineFor();
    expect(types(screener.finalTranscript(
      "Hi, the person you're calling is using a screening service. Go ahead and say your name and why you're calling.", 2_500,
    ))).toEqual(["resume_conversation"]);
    expect(screener.decision).toMatchObject({ reason: "call_screening" });
  });

  it("hangs up on a full mailbox without trying to leave anything", () => {
    const machine = machineFor();
    const commands = machine.finalTranscript("The mailbox is full and cannot accept new messages. Goodbye.", 3_000);
    expect(commands).toEqual([{ type: "hold_assistant" }, { type: "end_call", outcome: "mailbox_full" }]);
    expect(machine.beepObserved).toBe(false);
  });

  it("hangs up on a mailbox when there is no message to leave", () => {
    const machine = machineFor({ hasMessage: false });
    machine.finalTranscript("Please leave a message after the tone", 2_000);
    expect(machine.audio({ kind: "sound_end", atMs: 6_000, durationMs: 5_600 }))
      .toEqual([{ type: "end_call", outcome: "no_message" }]);
  });

  it("leaves the message on end-of-greeting silence when no beep comes", () => {
    const machine = machineFor();
    machine.audio({ kind: "sound_start", atMs: 100 });
    machine.finalTranscript("You have reached the Smiths, leave a message", 3_000);
    machine.audio({ kind: "sound_end", atMs: 5_000, durationMs: 4_900 });
    expect(machine.tick(6_000)).toEqual([]);
    expect(machine.tick(6_600)).toEqual([{ type: "deliver_voicemail", cue: "silence" }]);
  });

  it("leaves the message at beepMaxWait when the line never goes quiet", () => {
    const machine = machineFor();
    machine.finalTranscript("Please leave a message after the tone", 2_000);
    machine.audio({ kind: "sound_end", atMs: 6_500, durationMs: 6_400 });
    machine.audio({ kind: "sound_start", atMs: 6_600 });
    expect(machine.tick(29_999)).toEqual([]);
    expect(machine.tick(30_000)).toEqual([{ type: "deliver_voicemail", cue: "timeout" }]);
  });

  it("leaves the message immediately when beepMaxWait is zero", () => {
    const machine = machineFor({ beepMaxWaitMs: 0 });
    machine.finalTranscript("Leave your message after the beep", 2_000);
    expect(machine.audio({ kind: "sound_end", atMs: 5_000, durationMs: 4_600 }))
      .toEqual([{ type: "deliver_voicemail", cue: "immediate" }]);
  });

  it("gives way to a person who picks up while waiting for the beep or mid-message", () => {
    const waiting = machineFor();
    waiting.finalTranscript("Please leave a message", 2_000);
    waiting.audio({ kind: "sound_end", atMs: 5_000, durationMs: 4_700 });
    expect(types(waiting.finalTranscript("Hello? Who is this?", 6_000))).toEqual(["release_assistant", "resume_conversation"]);
    expect(types(machineFor().finalTranscript("who is this?", 500))).toEqual(["resume_conversation"]);

    const leaving = machineFor();
    leaving.finalTranscript("Please leave a message after the tone", 2_000);
    leaving.audio({ kind: "sound_end", atMs: 5_000, durationMs: 4_700 });
    leaving.audio({ kind: "beep", atMs: 5_400, frequencyHz: 1_000, durationMs: 300 });
    expect(leaving.state).toBe("leaving");
    expect(types(leaving.finalTranscript("hello?", 7_000))).toEqual(["abort_delivery", "release_assistant", "resume_conversation"]);
    expect(leaving.delivered()).toEqual([]);
  });

  it("counts a repeated signal once", () => {
    const machine = machineFor();
    machine.finalTranscript("please leave a message", 2_000);
    machine.finalTranscript("please leave a message", 2_000);
    machine.finalTranscript("Please leave a message.", 2_100);
    expect(machine.state).toBe("machine_suspected");
  });

  it("asks the model at a checkpoint only about words it has not yet classified", () => {
    const machine = machineFor();
    machine.finalTranscript("It's the Patel household", 1_000);
    const first = machine.tick(5_000).filter((command) => command.type === "classify");
    expect(first).toEqual([expect.objectContaining({ transcript: "It's the Patel household", checkpoint: 0 })]);
    // Nothing new was said: the next checkpoint does not pay to ask again.
    expect(machine.tick(10_000).filter((command) => command.type === "classify")).toEqual([]);
    machine.finalTranscript("We can't get to the phone", 11_000);
    expect(machine.tick(15_000).filter((command) => command.type === "classify")).toEqual([
      expect.objectContaining({ transcript: "It's the Patel household We can't get to the phone", checkpoint: 2 }),
    ]);
  });

  it("asks the model at each checkpoint only when there is something to classify, then gives up as unknown", () => {
    const quiet = machineFor();
    const commands: VoicemailCommand[] = [];
    for (let now = 0; now <= 36_000; now += 1_000) commands.push(...quiet.tick(now));
    expect(commands.filter((command) => command.type === "classify")).toEqual([]);
    expect(quiet.decision).toMatchObject({ answerKind: "unknown", reason: "checkpoints_exhausted" });

    const talking = machineFor({ maxRetries: 3 });
    talking.finalTranscript("umm this is uh the office line", 1_000);
    const asked = [0, 5_000, 10_000, 15_000, 20_000].flatMap((now) => {
      talking.finalTranscript(`and more words at ${now}`, now);
      return talking.tick(now);
    }).filter((command) => command.type === "classify");
    expect(asked.map((command) => command.type === "classify" && command.checkpoint)).toEqual([0, 1, 2]);
  });

  it("uses a confident model verdict as evidence and ignores an unsure one or a late one", () => {
    const machine = machineFor();
    machine.finalTranscript("this is the office line", 1_000);
    expect(machine.modelVerdict({ verdict: "machine", confidence: 0.5 }, 5_100)).toEqual([]);
    expect(types(machine.modelVerdict({ verdict: "machine", confidence: 0.9 }, 5_200))).toEqual(["hold_assistant"]);
    machine.audio({ kind: "sound_end", atMs: 6_000, durationMs: 5_000 });
    expect(machine.state).toBe("awaiting_cue");
    machine.cancel();
    expect(machine.modelVerdict({ verdict: "human", confidence: 1 }, 7_000)).toEqual([]);
    expect(machine.finalTranscript("hello?", 7_000)).toEqual([]);
    expect(machine.tick(40_000)).toEqual([]);
    expect(machine.state).toBe("cancelled");
  });

  it("ends without retrying when the message cannot be left", () => {
    const machine = machineFor({ beepMaxWaitMs: 0 });
    machine.finalTranscript("leave a message after the tone", 1_000);
    machine.audio({ kind: "sound_end", atMs: 5_000, durationMs: 4_500 });
    expect(machine.deliveryFailed()).toEqual([{ type: "end_call", outcome: "delivery_failed" }]);
    expect(machine.delivered()).toEqual([]);
  });

  it("ignores audio-only evidence in transcript mode", () => {
    const machine = machineFor({ mode: "transcript" });
    machine.audio({ kind: "sound_end", atMs: 6_000, durationMs: 6_000 });
    expect(machine.audio({ kind: "beep", atMs: 6_500, frequencyHz: 1_000, durationMs: 300 })).toEqual([]);
    expect(machine.state).toBe("monitoring");
  });

  it("still decides from audio when there is no transcript at all", () => {
    const machine = machineFor();
    machine.audio({ kind: "sound_start", atMs: 100 });
    machine.audio({ kind: "sound_end", atMs: 5_500, durationMs: 5_400 });
    expect(types(machine.audio({ kind: "beep", atMs: 6_000, frequencyHz: 1_000, durationMs: 400 })))
      .toEqual(["hold_assistant", "deliver_voicemail"]);
  });
});

describe("transcript evidence", () => {
  it.each([
    ["Deje su mensaje después del tono", "machine_phrase"],
    ["Laissez un message après le bip", "machine_phrase"],
    ["Bitte hinterlassen Sie eine Nachricht nach dem Signalton", "machine_phrase"],
    ["Deixe sua mensagem após o sinal", "machine_phrase"],
    ["El buzón está lleno", "mailbox_full"],
    ["Hola?", "human_interaction"],
    ["Good morning, this is Dr Patel's office", "human_greeting"],
  ])("%s → %s", (text, signal) => {
    expect(transcriptSignals(text).signals).toContain(signal);
  });

  it("does not call a greeting that names a mailbox a human opener", () => {
    expect(transcriptSignals("Hello, you've reached John's voicemail").signals).not.toContain("human_greeting");
    expect(transcriptSignals("Hello, you've reached John's voicemail").signals).not.toContain("human_interaction");
  });
});
