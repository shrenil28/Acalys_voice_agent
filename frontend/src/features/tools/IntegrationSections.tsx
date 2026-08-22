"use client";

import { Plug } from "lucide-react";
import { cn } from "@/lib/utils";
import { ToolCard } from "./ToolCard";
import { ServerSettingsCard } from "./FunctionSections";
import { Checkbox, TextInput } from "./tool-form";
import {
  MCP_PROTOCOLS,
  type AcalysTool,
  type IntegrationConfig,
  type McpProtocol,
} from "@/types/acalys-tool";

type SectionProps = {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
};

function useIntegration({ tool, onChange }: SectionProps) {
  return (updates: Partial<IntegrationConfig>) =>
    onChange({ integration: { ...tool.integration, ...updates } });
}

/** MCP: the function tool's server settings plus a protocol choice. */
export function McpSections(props: SectionProps) {
  const { tool } = props;
  const set = useIntegration(props);

  return (
    <>
      <ServerSettingsCard tool={tool} onChange={props.onChange} />

      <ToolCard
        title="MCP Settings"
        description="Configure the Model Context Protocol connection settings"
        icon={
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-white/60">
            <Plug className="h-4 w-4" />
          </span>
        }
      >
        <div>
          <p className="text-sm font-medium text-white">Protocol</p>
          <p className="mt-1 text-xs text-white/40">
            Choose the communication protocol for MCP server connections. Streamable HTTP (SHTTP) is
            recommended for most use cases.
          </p>

          <div className="mt-3 grid grid-cols-2 gap-3" role="radiogroup" aria-label="Protocol">
            {MCP_PROTOCOLS.map((protocol) => {
              const checked = tool.integration.mcpProtocol === protocol.value;
              return (
                <button
                  key={protocol.value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  onClick={() => set({ mcpProtocol: protocol.value as McpProtocol })}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
                    checked
                      ? "border-teal-500/60 bg-teal-500/5"
                      : "border-zinc-800 hover:bg-zinc-800/30",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                      checked ? "border-teal-500" : "border-zinc-600",
                    )}
                  >
                    {checked ? <span className="h-2 w-2 rounded-full bg-teal-500" /> : null}
                  </span>
                  <span>
                    <span className="block text-sm font-medium text-white">{protocol.label}</span>
                    <span className="mt-0.5 block text-xs text-white/40">{protocol.hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </ToolCard>
    </>
  );
}

export function GoogleSheetsSections(props: SectionProps) {
  const { tool } = props;
  const set = useIntegration(props);

  return (
    <ToolCard
      title="Google Sheets Settings"
      description="Configure the Google Sheet and range for this tool"
    >
      <div className="space-y-5">
        <RequiredField
          label="Spreadsheet ID"
          hint="The ID of the Google Sheet to append data to"
          value={tool.integration.spreadsheetId}
          onChange={(v) => set({ spreadsheetId: v })}
          placeholder="Enter Spreadsheet ID"
        />
        <RequiredField
          label="Range"
          hint="The range where the data should be appended (e.g., Sheet1, Sheet1!A:Z)"
          value={tool.integration.sheetRange}
          onChange={(v) => set({ sheetRange: v })}
          placeholder="Enter Range (e.g., Sheet1!A:Z)"
        />
      </div>
    </ToolCard>
  );
}

/**
 * Both Google Calendar actions share this form; only the copy differs between
 * creating an event and checking availability.
 */
export function GoogleCalendarSections(props: SectionProps & { mode: "create" | "availability" }) {
  const { tool, mode } = props;
  const set = useIntegration(props);
  const creating = mode === "create";

  return (
    <ToolCard
      title="Calendar Settings"
      description={
        creating
          ? "Configure the Google Calendar for event creation"
          : "Configure the Google Calendar availability check"
      }
    >
      <div className="space-y-5">
        <div>
          <p className="text-sm font-medium text-white">Calendar ID</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            {creating
              ? 'The ID of the Google Calendar. Defaults to "primary" if not specified.'
              : 'The ID of the Google Calendar to check. Defaults to "primary" if not specified.'}
          </p>
          <TextInput
            value={tool.integration.calendarId}
            onChange={(v) => set({ calendarId: v })}
            placeholder="Enter Calendar ID"
            ariaLabel="Calendar ID"
          />
        </div>

        <div>
          <p className="text-sm font-medium text-white">Timezone</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            {creating
              ? "The time zone for the calendar event (e.g., America/New_York). Defaults to UTC if not specified."
              : "The time zone for the availability check (e.g., America/New_York). Defaults to UTC if not specified."}
          </p>
          <TextInput
            value={tool.integration.timezone}
            onChange={(v) => set({ timezone: v })}
            placeholder="America/New_York"
            ariaLabel="Timezone"
          />
        </div>
      </div>
    </ToolCard>
  );
}

/**
 * GoHighLevel's two calendar actions. Event creation takes only a calendar id;
 * the availability check also takes a timezone.
 */
export function GhlCalendarSections(props: SectionProps & { mode: "create" | "availability" }) {
  const { tool, mode } = props;
  const set = useIntegration(props);
  const creating = mode === "create";

  return (
    <ToolCard
      title="Calendar Settings"
      description={
        creating
          ? "Configure the GoHighLevel calendar for event creation"
          : "Configure the GoHighLevel calendar availability check"
      }
    >
      <div className="space-y-5">
        <RequiredField
          label="Calendar ID"
          hint={
            creating
              ? "The ID of the GoHighLevel Calendar."
              : "The ID of the GoHighLevel Calendar to check."
          }
          value={tool.integration.calendarId}
          onChange={(v) => set({ calendarId: v })}
          placeholder="Enter Calendar ID"
        />

        {creating ? null : (
          <div>
            <p className="text-sm font-medium text-white">Timezone</p>
            <p className="mb-2 mt-1 text-xs text-white/40">
              The time zone for the availability check (e.g., America/New_York). Defaults to UTC if
              not specified.
            </p>
            <TextInput
              value={tool.integration.timezone}
              onChange={(v) => set({ timezone: v })}
              placeholder="America/New_York"
              ariaLabel="Timezone"
            />
          </div>
        )}
      </div>
    </ToolCard>
  );
}

/** GoHighLevel's contact actions differ only in their wording. */
export function GhlContactSections(props: SectionProps & { mode: "create" | "get" }) {
  const { tool, mode } = props;
  const set = useIntegration(props);
  const creating = mode === "create";

  return (
    <ToolCard
      title="Contact Settings"
      description={
        creating ? "Configure how to create the contact" : "Configure how to retrieve the contact information"
      }
    >
      <div>
        <Checkbox
          checked={tool.integration.useCustomerPhone}
          onChange={(v) => set({ useCustomerPhone: v })}
          label="Use Customer Phone"
        />
        <p className="mt-1.5 pl-6 text-xs text-white/40">
          Use the phone number from the current conversation to{" "}
          {creating ? "create" : "get"} the contact.
        </p>
      </div>
    </ToolCard>
  );
}

function RequiredField({
  label,
  hint,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div>
      <p className="text-sm font-medium text-white">
        {label} <span className="text-red-500">*</span>
      </p>
      <p className="mb-2 mt-1 text-xs text-white/40">{hint}</p>
      <TextInput value={value} onChange={onChange} placeholder={placeholder} ariaLabel={label} />
    </div>
  );
}
