"use client";

import { useState } from "react";
import { Phone, Plus } from "lucide-react";
import { ToolCard } from "./ToolCard";
import { useStableRowKeys } from "./stable-row-keys";
import { useDismiss } from "../assistants/panel-primitives";
import { DestinationEditor } from "./DestinationEditor";
import { VoicemailSections } from "./VoicemailSections";
import { DtmfSections, SmsSections } from "./DtmfSmsSections";
import { SipRequestSections } from "./SipRequestSections";
import { HandoffSections, QuerySections } from "./HandoffQuerySections";
import { FunctionSections } from "./FunctionSections";
import { ApiRequestSections } from "./ApiRequestSections";
import {
  GhlCalendarSections,
  GhlContactSections,
  GoogleCalendarSections,
  GoogleSheetsSections,
  McpSections,
} from "./IntegrationSections";
import {
  createDestination,
  type AcalysTool,
  type DestinationKind,
  type ToolDestination,
} from "@/types/acalys-tool";

/**
 * Every tool type has its own middle section between Tool Settings and
 * Messages — transferCall gets Destinations, apiRequest gets URL/method/headers,
 * query gets knowledge bases, and so on.
 *
 * Only the types whose forms we have a design for are implemented; the rest
 * render nothing extra rather than showing a form invented from guesswork. Add
 * a case here as each design comes in.
 */
export function ToolTypeSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  switch (tool.apiType) {
    case "transferCall":
      return <DestinationsCard tool={tool} onChange={onChange} />;
    case "voicemail":
      return <VoicemailSections tool={tool} onChange={onChange} />;
    case "dtmf":
      return <DtmfSections tool={tool} onChange={onChange} />;
    case "sms":
      return <SmsSections tool={tool} onChange={onChange} />;
    case "sipRequest":
      return <SipRequestSections tool={tool} onChange={onChange} />;
    case "handoff":
      return <HandoffSections tool={tool} onChange={onChange} />;
    case "query":
      return <QuerySections tool={tool} onChange={onChange} />;
    case "function":
      return <FunctionSections tool={tool} onChange={onChange} />;
    case "apiRequest":
      return <ApiRequestSections tool={tool} onChange={onChange} />;
    case "mcp":
      return <McpSections tool={tool} onChange={onChange} />;
    case "google.sheets.row.append":
      return <GoogleSheetsSections tool={tool} onChange={onChange} />;
    case "google.calendar.event.create":
      return <GoogleCalendarSections tool={tool} onChange={onChange} mode="create" />;
    case "google.calendar.availability.check":
      return <GoogleCalendarSections tool={tool} onChange={onChange} mode="availability" />;
    case "gohighlevel.calendar.event.create":
      return <GhlCalendarSections tool={tool} onChange={onChange} mode="create" />;
    case "gohighlevel.calendar.availability.check":
      return <GhlCalendarSections tool={tool} onChange={onChange} mode="availability" />;
    case "gohighlevel.contact.create":
      return <GhlContactSections tool={tool} onChange={onChange} mode="create" />;
    case "gohighlevel.contact.get":
      return <GhlContactSections tool={tool} onChange={onChange} mode="get" />;
    // Slack needs nothing beyond Tool Settings and Messages.
    default:
      return null;
  }
}

function DestinationsCard({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));
  // Keyed so a row survives the server replacing a new destination's id on autosave.
  const destinationKeys = useStableRowKeys(tool.destinations);

  const add = (kind: DestinationKind) => {
    setMenuOpen(false);
    onChange({ destinations: [...tool.destinations, createDestination(kind)] });
  };

  return (
    <ToolCard
      title="Destinations"
      description="Configure destinations for call transfers"
      count={tool.destinations.length}
      action={
        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Destination
          </button>

          {menuOpen ? (
            <div className="absolute right-0 top-9 z-50 w-48 rounded-lg border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
              <button
                type="button"
                onClick={() => add("phone")}
                className="w-full cursor-pointer px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
              >
                Phone Number
              </button>
              <button
                type="button"
                onClick={() => add("sip")}
                className="w-full cursor-pointer px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
              >
                SIP
              </button>
            </div>
          ) : null}
        </div>
      }
    >
      {tool.destinations.length === 0 ? (
        <div className="rounded-lg border border-zinc-800 py-10 text-center">
          <Phone className="mx-auto h-7 w-7 text-white/25" />
          <p className="mt-3 text-sm font-semibold text-white">No destinations configured</p>
          <p className="mt-1 text-xs text-white/40">
            Click &quot;Add Destination&quot; to add a transfer destination.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {tool.destinations.map((destination, index) => (
            <DestinationEditor
              key={destinationKeys[index]}
              destination={destination}
              onChange={(updates: Partial<ToolDestination>) =>
                onChange({
                  destinations: tool.destinations.map((d) =>
                    d.id === destination.id ? { ...d, ...updates } : d,
                  ),
                })
              }
              onDelete={() =>
                onChange({
                  destinations: tool.destinations.filter((d) => d.id !== destination.id),
                })
              }
            />
          ))}
        </div>
      )}
    </ToolCard>
  );
}

