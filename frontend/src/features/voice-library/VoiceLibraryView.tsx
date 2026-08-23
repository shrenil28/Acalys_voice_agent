"use client";

/**
 * Resources → Voice Library.
 *
 * A filter bar over a grid of preview cards. The four filters and the search
 * box all narrow the same list and compose, so an empty result is reachable —
 * picking British, which no first-party voice carries yet, is the easy case.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { AudioWaveform, Search } from "lucide-react";
import { ComposerIcon } from "@/components/dashboard/icons";
import { VoiceCard } from "./VoiceCard";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import {
  VOICES,
  VOICE_ACCENTS,
  VOICE_GENDERS,
  VOICE_LIBRARY_PROVIDERS,
  VOICE_SCOPES,
} from "./voice-library-data";

const PROVIDER_OPTIONS = VOICE_LIBRARY_PROVIDERS.map((p) => ({ id: p, label: p }));

export function VoiceLibraryView() {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string | null>("Acalys");
  const [gender, setGender] = useState<string | null>(null);
  const [accent, setAccent] = useState<string | null>(null);
  const [scope, setScope] = useState<string | null>("all");
  /** Only one preview runs at a time, so the grid can't play over itself. */
  const [playingId, setPlayingId] = useState<string | null>(null);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return VOICES.filter((voice) => {
      if (provider && voice.provider !== provider) return false;
      if (gender && voice.gender !== gender) return false;
      if (accent && voice.accent !== accent) return false;
      if (scope === "mine" && !voice.owned) return false;
      if (q && !voice.name.toLowerCase().includes(q) && !voice.slug.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [query, provider, gender, accent, scope]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Voice Library</h1>

        <Link
          href="/"
          aria-label="Open Composer"
          className="ml-auto flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
        >
          <span className="relative flex h-5 w-5 items-center justify-center">
            <span
              aria-hidden
              className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
            />
            <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
          </span>
          Composer
        </Link>
      </div>

      <div className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search voices..."
            aria-label="Search voices"
            className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 pl-9 pr-3 text-sm leading-5 text-white outline-none transition-colors placeholder:text-white/40 focus:border-teal-500/60"
          />
        </div>

        <div className="grid shrink-0 grid-cols-2 gap-2 md:flex md:items-center">
          <FilterSelect
            value={provider}
            options={PROVIDER_OPTIONS}
            placeholder="Provider"
            onChange={setProvider}
            className="md:w-[145px]"
          />
          <FilterSelect
            value={gender}
            options={VOICE_GENDERS}
            placeholder="Gender"
            onChange={setGender}
            className="md:w-[145px]"
          />
          <FilterSelect
            value={accent}
            options={VOICE_ACCENTS}
            placeholder="Accent"
            onChange={setAccent}
            className="md:w-[145px]"
          />
          <FilterSelect
            value={scope}
            options={VOICE_SCOPES}
            placeholder="All voices"
            onChange={setScope}
            clearable={false}
            className="md:w-[145px]"
          />
        </div>
      </div>

      <div className="hide-scrollbar grow overflow-y-auto px-4 pb-4">
        {matches.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-white/5">
              <AudioWaveform className="h-5 w-5 text-white/50" />
            </span>
            <h2 className="mt-5 text-xl font-semibold text-white">No voices match these filters</h2>
            <p className="mt-2 text-sm text-white/50">
              Try a different provider, or clear a filter to widen the search.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {matches.map((voice) => (
              <VoiceCard
                key={voice.id}
                voice={voice}
                playing={playingId === voice.id}
                onTogglePlay={() => setPlayingId((id) => (id === voice.id ? null : voice.id))}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
