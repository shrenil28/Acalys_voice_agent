"use client";

import { Pause, Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { AcalysMarkIcon } from "@/components/dashboard/icons";
import { accentLabel } from "./voice-library-data";
import type { AcalysVoice } from "@/types/acalys-voice";

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] uppercase leading-4 tracking-wide text-white/55">
      {children}
    </span>
  );
}

export function VoiceCard({
  voice,
  playing,
  onTogglePlay,
}: {
  voice: AcalysVoice;
  playing: boolean;
  onTogglePlay: () => void;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-neutral-900 px-4 py-3 transition-colors",
        playing ? "border-teal-500/50" : "border-zinc-800 hover:border-zinc-700",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <AcalysMarkIcon className="h-3 w-3 shrink-0 text-white" />
          <span className="truncate text-[15px] font-medium leading-6 text-white">{voice.name}</span>
        </div>
        <p className="mt-0.5 truncate font-mono text-[13px] leading-5 text-white/35">{voice.slug}</p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge>{voice.version}</Badge>
          <Badge>{voice.gender}</Badge>
          <Badge>{accentLabel(voice.accent)}</Badge>
        </div>
      </div>

      <button
        type="button"
        aria-label={`${playing ? "Stop" : "Preview"} ${voice.name}`}
        aria-pressed={playing}
        onClick={onTogglePlay}
        className={cn(
          "flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors",
          playing
            ? "border-teal-500/60 bg-teal-500/15 text-teal-300"
            : "border-zinc-700 text-white/70 hover:border-zinc-600 hover:bg-white/5 hover:text-white",
        )}
      >
        {playing ? (
          <Pause className="h-3 w-3 fill-current" />
        ) : (
          <Play className="h-3 w-3 translate-x-[1px] fill-current" />
        )}
      </button>
    </div>
  );
}
