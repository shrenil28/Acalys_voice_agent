"use client";

import { useState } from "react";
import { AudioLines, Hourglass, Link2, ShieldCheck, Timer, Voicemail } from "lucide-react";
import type { AdvancedConfig, VoicemailBackoff, VoicemailDetection } from "@/types/acalys-assistant";
import { Dropdown, Field, Slider } from "../panel-primitives";

type RuntimeDetection = Extract<VoicemailDetection, { detector: "runtime" }>;

/** The server's defaults for a runtime plan, so the controls show what the runtime will use. */
const RUNTIME_DEFAULTS = {
  detector: "runtime",
  type: "audio",
  beepMaxWaitSeconds: 30,
  backoff: { startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 },
} as const satisfies RuntimeDetection;

const DETECTORS = [
  { value: "off", label: "Off" },
  { value: "runtime", label: "Acalys (Recommended)" },
];

const DETECTION_TYPES = [
  { value: "audio", label: "Audio + transcript" },
  { value: "transcript", label: "Transcript only" },
];

const HTTPS_URL = /^https:\/\/[^\s]+$/i;
const SHA256 = /^[0-9a-f]{64}$/;

const INPUT_CLASS =
  "w-full rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500";

/**
 * Automatic voicemail detection and the prerecorded message it can leave.
 *
 * Server state throughout: every control writes `advanced.voicemailDetection` or
 * `advanced.voicemailAudio` whole, so what is shown is what the runtime receives.
 */
export function VoicemailDetectionSettings({
  advanced,
  onUpdateAdvanced,
}: {
  advanced: AdvancedConfig;
  onUpdateAdvanced: (updates: Partial<AdvancedConfig>) => void;
}) {
  const detection = advanced.voicemailDetection ?? "off";
  const runtime = typeof detection === "object" && detection.detector === "runtime" ? detection : null;
  // Only an import can produce a carrier plan; it is refused at publish, so it is shown, never offered.
  const carrier = typeof detection === "object" && detection.detector === "carrier" ? detection : null;
  const detector = runtime ? "runtime" : carrier ? "carrier" : "off";
  const options = carrier ? [...DETECTORS, { value: "carrier", label: "Carrier (unavailable)" }] : DETECTORS;

  const plan = {
    type: runtime?.type ?? RUNTIME_DEFAULTS.type,
    beepMaxWaitSeconds: runtime?.beepMaxWaitSeconds ?? RUNTIME_DEFAULTS.beepMaxWaitSeconds,
    backoff: { ...RUNTIME_DEFAULTS.backoff, ...runtime?.backoff },
  };
  const writeRuntime = (patch: Partial<Omit<RuntimeDetection, "detector" | "backoff">> & { backoff?: VoicemailBackoff }) =>
    onUpdateAdvanced({
      voicemailDetection: {
        detector: "runtime",
        type: patch.type ?? plan.type,
        beepMaxWaitSeconds: patch.beepMaxWaitSeconds ?? plan.beepMaxWaitSeconds,
        backoff: { ...plan.backoff, ...patch.backoff },
      },
    });

  const setDetector = (value: string) => {
    if (value === detector) return;
    if (value === "off") onUpdateAdvanced({ voicemailDetection: "off" });
    if (value === "runtime") {
      writeRuntime(carrier?.beepMaxWaitSeconds === undefined ? {} : { beepMaxWaitSeconds: carrier.beepMaxWaitSeconds });
    }
  };

  const hasMessage = advanced.voicemailMessage.trim() !== "" || Boolean(advanced.voicemailAudio);

  return (
    <div className="space-y-6">
      <Field
        icon={<Voicemail className="h-4 w-4" />}
        title="Voicemail Detection"
        description="On answered outbound phone calls, Acalys listens to the callee's words and audio (the recording beep, the greeting's length, the silence after it) to tell a mailbox from a person. Can't be combined with a Voicemail Tool on the same assistant."
        trailing={
          <div className="w-[200px] shrink-0">
            <Dropdown ariaLabel="Voicemail Detection" value={detector} options={options} onChange={setDetector} />
          </div>
        }
      />

      {carrier ? (
        <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-200">
          This imported plan uses carrier answering-machine detection, which Acalys calls do not report. It cannot be
          published; switch to Acalys detection or turn it off.
        </p>
      ) : null}

      {runtime ? (
        <>
          {!hasMessage ? (
            <p className="rounded-lg border border-zinc-800 bg-black/30 px-3 py-2 text-xs leading-5 text-white/60">
              No voicemail message or audio is set, so a detected mailbox is hung up on without leaving a message.
            </p>
          ) : null}

          <Field
            icon={<AudioLines className="h-4 w-4" />}
            title="Detection Type"
            description="Audio also listens for the beep and the greeting's shape; transcript only reads the words."
            trailing={
              <div className="w-[200px] shrink-0">
                <Dropdown
                  ariaLabel="Voicemail Detection Type"
                  value={plan.type}
                  options={DETECTION_TYPES}
                  onChange={(value) => writeRuntime({ type: value === "transcript" ? "transcript" : "audio" })}
                />
              </div>
            }
          />

          <Field
            icon={<Hourglass className="h-4 w-4" />}
            title="Beep Max Wait"
            description="The longest wait from answer for the recording beep before the message is left anyway."
          >
            <Slider
              ariaLabel="Beep Max Wait"
              value={plan.beepMaxWaitSeconds}
              min={0}
              max={60}
              step={1}
              onChange={(value) => writeRuntime({ beepMaxWaitSeconds: value })}
              minLabel="0 sec"
              maxLabel="60 sec"
              displayValue={String(plan.beepMaxWaitSeconds)}
            />
          </Field>

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="First Check"
            description="When the first model check of the callee's words happens, in seconds after answer."
          >
            <Slider
              ariaLabel="Voicemail First Check"
              value={plan.backoff.startAtSeconds}
              min={0}
              max={60}
              step={0.5}
              onChange={(value) => writeRuntime({ backoff: { startAtSeconds: value } })}
              minLabel="0 sec"
              maxLabel="60 sec"
              displayValue={String(plan.backoff.startAtSeconds)}
            />
          </Field>

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="Check Interval"
            description="Seconds between later checks. Each runs only when new words were heard."
          >
            <Slider
              ariaLabel="Voicemail Check Interval"
              value={plan.backoff.frequencySeconds}
              min={2.5}
              max={60}
              step={0.5}
              onChange={(value) => writeRuntime({ backoff: { frequencySeconds: value } })}
              minLabel="2.5 sec"
              maxLabel="60 sec"
              displayValue={String(plan.backoff.frequencySeconds)}
            />
          </Field>

          <Field
            icon={<Timer className="h-4 w-4" />}
            title="Max Checks"
            description="After this many checks without a verdict, the call carries on as a conversation."
          >
            <Slider
              ariaLabel="Voicemail Max Checks"
              value={plan.backoff.maxRetries}
              min={1}
              max={20}
              step={1}
              onChange={(value) => writeRuntime({ backoff: { maxRetries: value } })}
              minLabel="1"
              maxLabel="20"
              displayValue={String(plan.backoff.maxRetries)}
            />
          </Field>

          <VoicemailAudioFields advanced={advanced} onUpdateAdvanced={onUpdateAdvanced} />
        </>
      ) : null}
    </div>
  );
}

/**
 * The prerecorded message. Inputs hold a draft and save on blur, when the value is valid: a
 * half-typed URL is never sent, and one the server would refuse is explained here instead.
 * Keyed by the saved value, so a change from elsewhere (a reload, another tab) replaces the draft.
 */
function VoicemailAudioFields({
  advanced,
  onUpdateAdvanced,
}: {
  advanced: AdvancedConfig;
  onUpdateAdvanced: (updates: Partial<AdvancedConfig>) => void;
}) {
  const audio = advanced.voicemailAudio ?? null;
  const [urlError, setUrlError] = useState<string | null>(null);
  const [digestError, setDigestError] = useState<string | null>(null);

  const saveUrl = (raw: string) => {
    const url = raw.trim();
    if (url === (audio?.url ?? "")) return setUrlError(null);
    if (url === "") {
      setUrlError(null);
      onUpdateAdvanced({ voicemailAudio: null });
      return;
    }
    if (!HTTPS_URL.test(url) || url.length > 2048) {
      setUrlError("Use a public https:// link to a WAV or MP3 file.");
      return;
    }
    setUrlError(null);
    // A new recording invalidates the old pin.
    onUpdateAdvanced({ voicemailAudio: { url } });
  };

  const saveDigest = (raw: string) => {
    const sha256 = raw.trim().toLowerCase();
    if (!audio || sha256 === (audio.sha256 ?? "")) return setDigestError(null);
    if (sha256 !== "" && !SHA256.test(sha256)) {
      setDigestError("A SHA-256 digest is 64 hexadecimal characters.");
      return;
    }
    setDigestError(null);
    onUpdateAdvanced({ voicemailAudio: sha256 === "" ? { url: audio.url } : { url: audio.url, sha256 } });
  };

  return (
    <>
      <Field
        icon={<Link2 className="h-4 w-4" />}
        title="Voicemail Audio"
        description="Optional. A WAV or MP3 (up to 8 MB, 2 minutes) played instead of speaking the voicemail message. If it can't be fetched in time, the voicemail message is spoken instead."
      >
        <input
          key={audio?.url ?? ""}
          type="url"
          inputMode="url"
          defaultValue={audio?.url ?? ""}
          placeholder="https://example.com/voicemail.mp3"
          aria-label="Voicemail Audio URL"
          aria-invalid={urlError ? true : undefined}
          onBlur={(event) => saveUrl(event.currentTarget.value)}
          className={INPUT_CLASS}
        />
        {urlError ? <p role="alert" className="mt-1.5 text-xs text-red-400">{urlError}</p> : null}
      </Field>

      {audio ? (
        <Field
          icon={<ShieldCheck className="h-4 w-4" />}
          title="Audio SHA-256"
          description="Optional. Pins the exact recording: if the file at the link changes, it is not played."
        >
          <input
            key={`${audio.url}:${audio.sha256 ?? ""}`}
            defaultValue={audio.sha256 ?? ""}
            spellCheck={false}
            placeholder="64 hexadecimal characters"
            aria-label="Voicemail Audio SHA-256"
            aria-invalid={digestError ? true : undefined}
            onBlur={(event) => saveDigest(event.currentTarget.value)}
            className={`${INPUT_CLASS} font-mono text-xs`}
          />
          {digestError ? <p role="alert" className="mt-1.5 text-xs text-red-400">{digestError}</p> : null}
        </Field>
      ) : null}
    </>
  );
}
