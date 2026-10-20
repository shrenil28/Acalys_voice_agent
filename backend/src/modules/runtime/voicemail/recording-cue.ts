import type { RuntimeAudioFrame } from "../runtime-adapters.js";
import { AudioEvidenceAnalyser, toAnalysisSamples } from "./audio-evidence.js";
import type { VoicemailDeliveryCue } from "./voicemail-detection-machine.js";

/** Quiet this long after the last sound means the greeting (and any beep) is over. */
export const RECORDING_CUE_SILENCE_MS = 1_500;
/** The longest a Voicemail Tool waits for its cue before leaving the message anyway. */
export const RECORDING_CUE_MAX_WAIT_MS = 20_000;

/**
 * Waits for a mailbox to start recording, for a Voicemail Tool with beep detection on.
 *
 * The model calls the Tool once it has read the greeting, which may be mid-greeting or after the
 * beep has already sounded. So there are three cues, whichever comes first:
 *
 *   - `beep`: a recording tone ends;
 *   - `silence`: nothing has been heard for `RECORDING_CUE_SILENCE_MS` -- the greeting is over,
 *     with its beep already past or never played;
 *   - `timeout`: `RECORDING_CUE_MAX_WAIT_MS` since waiting began, so a mailbox with hold music
 *     or a looping prompt still gets the message.
 *
 * Pure: frames and the clock are fed in, so it is tested without a call.
 */
export class RecordingCueWaiter {
  private readonly analyser = new AudioEvidenceAnalyser();
  private soundOpen = false;
  private lastSoundEndMs: number;

  constructor(private readonly startedAtMs: number, private readonly maxWaitMs = RECORDING_CUE_MAX_WAIT_MS) {
    this.lastSoundEndMs = startedAtMs;
  }

  audio(frame: RuntimeAudioFrame, atMs: number): VoicemailDeliveryCue | null {
    for (const evidence of this.analyser.push(toAnalysisSamples(frame.data, frame.sampleRateHz, frame.channels), atMs)) {
      if (evidence.kind === "beep") return "beep";
      if (evidence.kind === "sound_start") this.soundOpen = true;
      if (evidence.kind === "sound_end") {
        this.soundOpen = false;
        this.lastSoundEndMs = evidence.atMs;
      }
    }
    return this.tick(atMs);
  }

  tick(nowMs: number): VoicemailDeliveryCue | null {
    if (!this.soundOpen && nowMs - this.lastSoundEndMs >= RECORDING_CUE_SILENCE_MS) return "silence";
    if (nowMs - this.startedAtMs >= this.maxWaitMs) return "timeout";
    return null;
  }
}
