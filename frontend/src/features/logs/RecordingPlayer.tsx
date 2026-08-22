"use client";

/**
 * The recording player at the top of the call detail dialog.
 *
 * Two lanes — the assistant above, the caller below — drawn as a continuous
 * analog envelope rather than sampled bars, over a seconds ruler. The played
 * side is clipped in a shade warmer, and the playhead runs on animation frames
 * so it glides. The waveform is a real slider: click or drag to scrub, arrow
 * keys to step, space to play.
 */

import { useEffect, useRef, useState } from "react";
import { Download, Pause, Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../assistants/panel-primitives";
import { formatPlayerClock, type Waveform } from "./call-detail-data";

const SPEEDS = [1, 1.25, 1.5, 1.75, 2] as const;

/** Muted lane colours — the played half is only slightly brighter. */
const LANES = {
  assistant: { center: 30, height: 25, played: "#c9a13f", idle: "#6d5830" },
  user: { center: 82, height: 20, played: "#4fa79c", idle: "#2f6b64" },
} as const;

type Lane = (typeof LANES)[keyof typeof LANES];

const VIEW_WIDTH = 1000;
const VIEW_HEIGHT = 112;

/** One arrow press moves a second; holding shift moves five. */
const STEP_SECONDS = 1;

/** Vertical strokes for one lane, split into the played and unplayed halves. */
function lanePath(peaks: number[], lane: Lane, from: number, to: number): string {
  let path = "";
  for (let index = from; index < to; index += 1) {
    const x = (index / peaks.length) * VIEW_WIDTH;
    const amplitude = Math.max(0.4, peaks[index] * lane.height);
    path += `M${x.toFixed(2)} ${(lane.center - amplitude).toFixed(2)}V${(lane.center + amplitude).toFixed(2)}`;
  }
  return path;
}

export function RecordingPlayer({ waveform, durationSec }: { waveform: Waveform; durationSec: number }) {
  const duration = Math.max(1, durationSec);
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  /** Where the cursor sits over the track, 0–1, for the hover readout. */
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const speedRef = useDismiss(speedOpen, () => setSpeedOpen(false));
  const positionRef = useRef(0);
  const trackRef = useRef<HTMLDivElement>(null);

  // No audio file is attached to these calls, so the playhead runs on the frame
  // clock — the controls still behave the way the real player's do, and the head
  // advances every frame rather than in visible jumps.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();

    const step = (now: number) => {
      const elapsed = ((now - last) / 1000) * speed;
      last = now;
      const next = positionRef.current + elapsed;
      if (next >= duration) {
        positionRef.current = duration;
        setPosition(duration);
        setPlaying(false);
        return;
      }
      positionRef.current = next;
      setPosition(next);
      frame = requestAnimationFrame(step);
    };

    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, duration]);

  const seekTo = (seconds: number) => {
    const clamped = Math.min(duration, Math.max(0, seconds));
    positionRef.current = clamped;
    setPosition(clamped);
  };

  const seekToClientX = (clientX: number) => {
    const box = trackRef.current?.getBoundingClientRect();
    if (!box) return;
    seekTo(((clientX - box.left) / box.width) * duration);
  };

  // Dragging keeps scrubbing until the button is released, anywhere on screen.
  useEffect(() => {
    if (!scrubbing) return;
    const onMove = (event: PointerEvent) => {
      const box = trackRef.current?.getBoundingClientRect();
      if (!box) return;
      const next = Math.min(duration, Math.max(0, ((event.clientX - box.left) / box.width) * duration));
      positionRef.current = next;
      setPosition(next);
    };
    const onUp = () => setScrubbing(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [scrubbing, duration]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.shiftKey ? STEP_SECONDS * 5 : STEP_SECONDS;
    if (event.key === "ArrowRight") seekTo(positionRef.current + step);
    else if (event.key === "ArrowLeft") seekTo(positionRef.current - step);
    else if (event.key === "Home") seekTo(0);
    else if (event.key === "End") seekTo(duration);
    else if (event.key === " " || event.key === "Enter") setPlaying((v) => !v);
    else return;
    event.preventDefault();
  };

  const progress = position / duration;
  /** Samples left of the head are drawn played — the split is per sample, so the
      lanes stay visibly discrete rather than a continuous trace. */
  const playedSamples = Math.round(progress * waveform.assistant.length);
  const seconds = Math.ceil(duration);

  /** Which lane carries the sample under the cursor — silence when neither does. */
  const hoverSample = hoverRatio === null ? -1 : Math.min(
    waveform.assistant.length - 1,
    Math.floor(hoverRatio * waveform.assistant.length),
  );
  const assistantLevel = hoverSample < 0 ? 0 : waveform.assistant[hoverSample];
  const userLevel = hoverSample < 0 ? 0 : waveform.user[hoverSample];
  const hoverSpeaker =
    Math.max(assistantLevel, userLevel) < 0.06
      ? "silence"
      : assistantLevel >= userLevel
        ? "assistant speaking"
        : "caller speaking";
  const labelStep = seconds > 300 ? 60 : seconds > 120 ? 30 : seconds > 60 ? 10 : 5;

  return (
    <div>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-white/85">Recording</h3>
        <span className="font-mono text-base tabular-nums text-white/60">
          {formatPlayerClock(position)}
          <span className="text-white/25"> / {formatPlayerClock(duration)}</span>
        </span>
      </div>

      {/* Waveform + playhead */}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Recording position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(position)}
        aria-valuetext={`${formatPlayerClock(position)} of ${formatPlayerClock(duration)}`}
        onPointerDown={(event) => {
          setScrubbing(true);
          seekToClientX(event.clientX);
        }}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setHoverRatio(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)));
        }}
        onPointerLeave={() => setHoverRatio(null)}
        onKeyDown={onKeyDown}
        className="relative mt-2 cursor-pointer rounded outline-none ring-teal-600/40 focus-visible:ring-2"
      >
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          preserveAspectRatio="none"
          className="h-[104px] w-full touch-none select-none"
          aria-hidden
        >
          {(["assistant", "user"] as const).map((role) => {
            const lane = LANES[role];
            const peaks = waveform[role];
            return (
              <g key={role}>
                <line
                  x1={0}
                  x2={VIEW_WIDTH}
                  y1={lane.center}
                  y2={lane.center}
                  stroke={lane.idle}
                  strokeWidth={1}
                  opacity={0.6}
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={lanePath(peaks, lane, 0, playedSamples)}
                  stroke={lane.played}
                  strokeWidth={1.3}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={lanePath(peaks, lane, playedSamples, peaks.length)}
                  stroke={lane.idle}
                  strokeWidth={1.3}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
        </svg>

        {/* Hover readout: the time under the cursor, and which lane is loudest there. */}
        {hoverRatio !== null ? (
          <>
            <div
              aria-hidden
              className="pointer-events-none absolute top-0 h-[104px] w-px bg-white/15"
              style={{ left: `${hoverRatio * 100}%` }}
            />
            <div
              aria-hidden
              className={cn(
                // Sits inside the track so it never covers the heading above it.
                "pointer-events-none absolute top-1 z-10 whitespace-nowrap rounded-md border border-[#3a3a44] bg-[#26262d] px-2 py-1 text-[11px] shadow-xl",
                // Near an edge the bubble anchors inward instead of overrunning it.
                hoverRatio < 0.12 ? "translate-x-0" : hoverRatio > 0.88 ? "-translate-x-full" : "-translate-x-1/2",
              )}
              style={{ left: `${hoverRatio * 100}%` }}
            >
              <span className="font-mono tabular-nums text-white/85">
                {formatPlayerClock(hoverRatio * duration)}
              </span>
              <span className="ml-2 text-white/50">{hoverSpeaker}</span>
            </div>
          </>
        ) : null}

        {/* A plain hairline — no glow, no gradient. */}
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-0 h-[104px] w-px bg-white/35",
            !playing && !scrubbing && "transition-[left] duration-100 ease-out",
          )}
          style={{ left: `${progress * 100}%`, opacity: position > 0 ? 1 : 0 }}
        />

        {/* Seconds ruler */}
        <div className="relative mt-1 h-5">
          {Array.from({ length: seconds + 1 }, (_, second) => {
            const major = second % labelStep === 0;
            return (
              <span
                key={second}
                className="absolute top-0"
                style={{ left: `${(second / duration) * 100}%` }}
                aria-hidden
              >
                {/* Labelled seconds get a taller, brighter tick so the scale reads at a glance. */}
                <span className={cn("block w-px", major ? "h-4 bg-white/30" : "h-1.5 bg-white/12")} />
                {major && second > 0 ? (
                  <span className="absolute left-1.5 top-0 font-mono text-[10px] leading-none text-white/45">
                    {second}
                  </span>
                ) : null}
              </span>
            );
          })}
        </div>
      </div>

      {/* Transport controls */}
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          aria-label={playing ? "Pause recording" : "Play recording"}
          onClick={() => setPlaying((v) => !v)}
          className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-md bg-teal-700/70 text-white/90 transition-colors hover:bg-teal-700"
        >
          {playing ? <Pause className="h-4 w-4 fill-current" /> : <Play className="h-4 w-4 fill-current" />}
        </button>

        <div ref={speedRef} className="relative">
          <button
            type="button"
            aria-haspopup="listbox"
            aria-expanded={speedOpen}
            onClick={() => setSpeedOpen((v) => !v)}
            className="flex h-9 cursor-pointer items-center gap-1 rounded-md border border-[#33333c] px-3 text-sm text-white/70 transition-colors hover:border-[#45454f] hover:text-white/90"
          >
            {speed}x
          </button>
          {speedOpen ? (
            <div className="absolute left-0 top-full z-40 mt-1 w-[76px] rounded-md border border-[#36363f] bg-[#212127] py-1 shadow-xl">
              {SPEEDS.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => {
                    setSpeed(option);
                    setSpeedOpen(false);
                  }}
                  className={cn(
                    "block w-full cursor-pointer px-3 py-1.5 text-left text-sm transition-colors hover:bg-[#2a2a31]",
                    option === speed ? "bg-[#2e2e36] text-white/90" : "text-white/65",
                  )}
                >
                  {option}x
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="ml-auto flex h-9 cursor-pointer items-center gap-1.5 rounded-md border border-[#33333c] px-3 text-sm text-white/70 transition-colors hover:border-[#45454f] hover:text-white/90"
        >
          <Download className="h-3.5 w-3.5" />
          Audio
        </button>
      </div>
    </div>
  );
}
