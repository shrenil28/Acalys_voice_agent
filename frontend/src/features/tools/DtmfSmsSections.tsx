"use client";

import { Info } from "lucide-react";
import { ToolCard } from "./ToolCard";
import { Checkbox, TextArea, TextInput } from "./tool-form";
import type { AcalysTool } from "@/types/acalys-tool";

/** The single SIP-INFO switch that sits between Settings and Messages. */
export function DtmfSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-neutral-900 px-5 py-4">
      <div className="flex items-center gap-1.5">
        <Checkbox
          checked={tool.dtmf.sendViaSipInfo}
          onChange={(v) => onChange({ dtmf: { ...tool.dtmf, sendViaSipInfo: v } })}
          label="Send DTMF via SIP INFO"
        />
        <Info className="h-3.5 w-3.5 text-white/30" />
      </div>
      <p className="mt-1.5 pl-6 text-xs text-white/40">
        Use SIP INFO messages for DTMF signaling instead of RFC 2833 (RTP events)
      </p>
    </section>
  );
}

export function SmsSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const set = (updates: Partial<AcalysTool["sms"]>) =>
    onChange({ sms: { ...tool.sms, ...updates } });

  return (
    <ToolCard title="SMS Settings" description="Configure SMS tool settings">
      <div className="space-y-5">
        <div>
          <p className="text-sm font-medium text-white">From Phone Number</p>
          <p className="mt-1 text-xs text-white/40">
            Select one of your configured Twilio phone numbers.
          </p>
          {/* No numbers exist until the Phone Numbers page can add them. */}
          <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-center text-sm text-amber-200/90">
            No configured Twilio numbers found. Add one in Phone Numbers.
          </p>
        </div>

        <div>
          <p className="text-sm font-medium text-white">To Phone Number (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional preset recipient. Supports LiquidJS templates (e.g. {"{{customer.number}}"});
            when set, this overrides any model-provided value.
          </p>
          <TextInput
            value={tool.sms.toNumber}
            onChange={(v) => set({ toNumber: v })}
            placeholder={"+15551234567 or {{customer.number}}"}
            ariaLabel="To phone number"
          />
        </div>

        <div>
          <p className="text-sm font-medium text-white">Message Body (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional preset message body. Supports LiquidJS templates (e.g.{" "}
            {"{{appointmentDate}}"}); when set, this overrides any model-provided value.
          </p>
          <TextArea
            value={tool.sms.messageBody}
            onChange={(v) => set({ messageBody: v })}
            placeholder={"e.g., Your appointment is confirmed for {{appointmentDate}}."}
            ariaLabel="Message body"
            rows={3}
          />
        </div>
      </div>
    </ToolCard>
  );
}
