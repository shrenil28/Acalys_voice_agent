"use client";

/**
 * Settings → Integrations.
 *
 * A searchable catalogue of every provider the dashboard can connect. Only the
 * Server Configuration card opens something — the custom-credential dialog —
 * since that's the one flow the capture covers.
 */

import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { SettingsHeader } from "./SettingsShell";
import { ServerConfigModal } from "./ServerConfigModal";
import {
  CUSTOM_CREDENTIAL_ID,
  INTEGRATIONS,
  INTEGRATION_SECTIONS,
  KIND_LABEL,
  type Integration,
} from "./integrations-data";

export function IntegrationsView() {
  const [query, setQuery] = useState("");
  const [serverConfigOpen, setServerConfigOpen] = useState(false);

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = q
      ? INTEGRATIONS.filter(
          (i) => i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q),
        )
      : INTEGRATIONS;
    return INTEGRATION_SECTIONS.map((section) => ({
      ...section,
      items: matches.filter((i) => i.kind === section.kind),
    })).filter((section) => section.items.length > 0);
  }, [query]);

  return (
    <>
      <SettingsHeader title="Integrations" />

      <div className="hide-scrollbar grow overflow-y-auto p-4">
        <div className="relative mb-5">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search integrations..."
            aria-label="Search integrations"
            className="h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 pl-9 pr-20 text-sm text-white outline-none transition-colors placeholder:text-white/40 focus:border-teal-500/60"
          />
          <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-1">
            <Kbd>Ctrl</Kbd>
            <Kbd>F</Kbd>
          </span>
        </div>

        {sections.length === 0 ? (
          <p className="py-16 text-center text-sm text-white/40">
            No integrations match your search.
          </p>
        ) : null}

        <div className="space-y-5">
          {sections.map((section) => (
            <section key={section.kind} className="rounded-lg border border-zinc-800/70 p-5">
              <h2 className="mb-4 text-base font-semibold text-white">{section.title}</h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-5">
                {section.items.map((integration) => (
                  <IntegrationCard
                    key={integration.id}
                    integration={integration}
                    onOpen={
                      integration.id === CUSTOM_CREDENTIAL_ID
                        ? () => setServerConfigOpen(true)
                        : undefined
                    }
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>

      {serverConfigOpen ? <ServerConfigModal onClose={() => setServerConfigOpen(false)} /> : null}
    </>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-white/60">
      {children}
    </kbd>
  );
}

function IntegrationCard({
  integration,
  onOpen,
}: {
  integration: Integration;
  onOpen?: () => void;
}) {
  const body = (
    <>
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold",
            integration.tone,
          )}
        >
          {integration.glyph ?? integration.name.charAt(0)}
        </span>
        <span className="font-mono text-[11px] tracking-wide text-white/40">
          {KIND_LABEL[integration.kind]}
        </span>
      </div>
      <p className="mt-2.5 text-sm font-semibold text-white">{integration.name}</p>
      <p className="mt-1 text-xs leading-5 text-white/45">{integration.description}</p>
    </>
  );

  const className =
    "rounded-lg border border-zinc-800 bg-neutral-900/60 p-4 text-left transition-colors hover:border-zinc-700 hover:bg-neutral-900";

  return onOpen ? (
    <button type="button" onClick={onOpen} className={cn(className, "cursor-pointer")}>
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  );
}
