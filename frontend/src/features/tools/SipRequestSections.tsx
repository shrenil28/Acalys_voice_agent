"use client";

import { Info } from "lucide-react";
import { Dropdown } from "../assistants/panel-primitives";
import { ParametersCard } from "./ToolExecutionSections";
import { SchemaBuilder } from "./SchemaBuilder";
import { TextArea } from "./tool-form";
import {
  SIP_REQUEST_VERBS,
  type AcalysTool,
  type SipRequestConfig,
  type SipVerbRequest,
} from "@/types/acalys-tool";

/** Options, Parameters, SIP verb, Headers and Body — the sipRequest form. */
export function SipRequestSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const sip = tool.sip;
  const set = (updates: Partial<SipRequestConfig>) => onChange({ sip: { ...sip, ...updates } });

  return (
    <>
      <ParametersCard tool={tool} onChange={onChange} />

      <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm leading-6 text-amber-200/90">
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
        SIP requests are only sent when using the <code className="font-mono">acalys.sip</code>{" "}
        transport. On other transports (Twilio, Daily, etc.), the request will be skipped.
      </p>

      <div>
        <p className="mb-1.5 text-sm font-medium text-white">SIP verb</p>
        <div className="w-40">
          <Dropdown
            value={sip.verb}
            options={SIP_REQUEST_VERBS.map((v) => ({ value: v, label: v }))}
            onChange={(v) => set({ verb: v as SipVerbRequest })}
            ariaLabel="SIP verb"
          />
        </div>
      </div>

      <div>
        <p className="text-sm font-medium text-white">Headers</p>
        <p className="mb-3 mt-1 text-xs text-white/40">
          Define SIP headers to include in the request (e.g., Content-Type, X-Custom-Header)
        </p>
        <SchemaBuilder block={sip.headers} onChange={(b) => set({ headers: b })} />
      </div>

      <div>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-white">Body</p>
            <p className="mt-1 text-xs text-white/40">
              Use a raw string body, or define a JSON schema for a structured body the model should
              populate.
            </p>
          </div>
          <div className="w-44 shrink-0">
            <Dropdown
              value={sip.bodyMode}
              options={[
                { value: "raw", label: "Raw string" },
                { value: "schema", label: "Schema builder" },
              ]}
              onChange={(v) => set({ bodyMode: v as SipRequestConfig["bodyMode"] })}
              ariaLabel="Body mode"
            />
          </div>
        </div>

        <div className="mt-3">
          {sip.bodyMode === "raw" ? (
            <TextArea
              value={sip.bodyRaw}
              onChange={(v) => set({ bodyRaw: v })}
              placeholder="Body to include in the SIP request"
              ariaLabel="Raw body"
              rows={4}
            />
          ) : (
            <SchemaBuilder block={sip.body} onChange={(b) => set({ body: b })} />
          )}
        </div>
      </div>
    </>
  );
}

