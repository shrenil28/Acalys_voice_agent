"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import Link from "next/link";
import { messagingApi, type MessagingEndpoint, type MessagingReadinessStatus, type MessagingRegistration, type MessagingRequirement } from "@/lib/api/messaging";
import { messageOf } from "@/lib/api/client";

/**
 * Whether this number's sender can send, as Acalys' messaging controls see it (SMS phase 2).
 *
 * The words are deliberate: Acalys applies controls and keeps records; it does not certify that
 * anything is legally compliant, so nothing here says "compliant". "Legacy policy" means the
 * behaviour from before registration checks existed is in effect for this sender.
 */
export const READINESS: Record<MessagingReadinessStatus, { label: string; description: string; tone: "ready" | "pending" | "error" | "neutral" }> = {
  legacy: { label: "Legacy policy", tone: "neutral", description: "No registration is linked to this number, so texts are sent as before. Opt-outs are always enforced." },
  ready: { label: "Messaging ready", tone: "ready", description: "Every registration this number relies on is approved." },
  pending: { label: "Registration pending", tone: "pending", description: "A registration this number relies on is not approved yet, so it cannot send." },
  action_required: { label: "Action required", tone: "pending", description: "A registration this number relies on needs to be completed or replaced before it can send." },
  blocked: { label: "Blocked", tone: "error", description: "This number cannot send texts until the problem below is resolved." },
};

const TONE = { ready: "text-teal-300", pending: "text-amber-300", error: "text-rose-300", neutral: "text-white/60" } as const;

const REGISTRATION_TYPE: Record<MessagingRegistration["type"], string> = {
  us_a2p_brand: "US A2P brand",
  us_a2p_campaign: "US A2P campaign",
  us_toll_free: "US toll-free verification",
  us_short_code: "US short code",
  india_principal_entity: "India principal entity",
  india_header: "India header",
  india_content_template: "India content template",
  india_consent_template: "India consent template",
  india_telemarketer_chain: "India telemarketer chain",
};

const REGISTRATION_STATUS: Record<MessagingRegistration["status"], string> = {
  draft: "Draft",
  action_required: "Action required",
  submitted: "Submitted",
  pending: "Pending",
  approved: "Registration approved",
  rejected: "Rejected",
  suspended: "Suspended",
  expired: "Expired",
  cancelled: "Cancelled",
};

const REQUIREMENT_LABEL: Record<string, string> = {
  us_a2p_brand: "A2P brand",
  us_a2p_campaign: "A2P campaign",
  endpoint_assignment: "Number attached to its campaign",
  us_toll_free: "Toll-free verification",
  sender_class: "Number type",
  india_principal_entity: "Principal Entity",
  india_header: "Header",
  india_telemarketer_chain: "Telemarketer chain",
  india_route: "Delivery route",
};

const REQUIREMENT_STATUS: Record<MessagingRequirement["status"], { label: string; tone: keyof typeof TONE }> = {
  met: { label: "Done", tone: "ready" },
  pending: { label: "Under review", tone: "pending" },
  action_required: { label: "Action required", tone: "pending" },
  blocked: { label: "Blocked", tone: "error" },
  missing: { label: "Not started", tone: "neutral" },
};

/** The backend's checklist for the sender's route, in its own order. */
export function RequirementList({ requirements }: { requirements: MessagingRequirement[] }) {
  if (requirements.length === 0) return null;
  return (
    <ul role="list" aria-label="Requirements" className="flex flex-col gap-1">
      {requirements.map((requirement) => {
        const status = REQUIREMENT_STATUS[requirement.status] ?? REQUIREMENT_STATUS.action_required;
        return (
          <li key={requirement.type} className="flex items-center gap-2 text-[12px]">
            <span className="text-white/70">{REQUIREMENT_LABEL[requirement.type] ?? requirement.type}</span>
            <span className={cn("ml-auto", TONE[status.tone])}>{status.label}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** An approval only the customer has reported is shown as such, never as an approval. */
export function registrationStatusLabel(registration: Pick<MessagingRegistration, "status" | "verified">): string {
  if (registration.status === "approved" && !registration.verified) return "Approval not verified";
  return REGISTRATION_STATUS[registration.status] ?? "Unknown";
}

export function NumberMessagingCompliance({ phoneNumberId }: { phoneNumberId: string }) {
  const [endpoint, setEndpoint] = useState<MessagingEndpoint | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    messagingApi.endpointsForNumber(phoneNumberId, controller.signal).then((page) => {
      if (!controller.signal.aborted) { setEndpoint(page.items.find((item) => item.active) ?? page.items[0] ?? null); setError(null); }
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(messageOf(cause));
    });
    return () => controller.abort();
  }, [phoneNumberId]);

  if (error) return <p role="alert" className="text-xs text-rose-300">{error}</p>;
  if (endpoint === undefined) return null;
  if (endpoint === null) return <p className="text-xs text-white/45">This number has no messaging sender yet.</p>;
  const readiness = READINESS[endpoint.messagingCompliance.status] ?? READINESS.blocked;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="text-[13px] text-white/80">Compliance</span>
        <span className={cn("ml-auto text-[13px]", TONE[readiness.tone])}>{readiness.label}</span>
      </div>
      <p className="text-xs text-white/50">{readiness.description}</p>
      {endpoint.inboundRoute && endpoint.inboundRoute.status !== "confirmed" ? (
        <p className="text-xs text-amber-300">
          {endpoint.inboundRoute.status === "failed" || endpoint.inboundRoute.status === "removed"
            ? "Acalys could not confirm that replies to this number (including STOP) reach it, so it cannot send texts. Check the number in your provider account."
            : "Acalys is setting this number up so that replies (including STOP) reach it. It can send texts once that is confirmed."}
        </p>
      ) : null}
      {endpoint.messagingCompliance.grace ? (
        <p className="text-xs text-amber-300">This number texted before US registration was required, so it can keep sending for now. Register it to keep texting US numbers.</p>
      ) : null}
      <RequirementList requirements={endpoint.messagingCompliance.requirements ?? []} />
      {endpoint.messagingCompliance.jurisdiction === "US" && endpoint.messagingCompliance.status !== "ready" ? (
        <Link href={`/phone-numbers/us-messaging?endpoint=${encodeURIComponent(endpoint.id)}`} className="text-xs text-teal-300 hover:text-teal-200">
          Set up US messaging
        </Link>
      ) : null}
      {endpoint.registrations.length > 0 ? (
        <ul role="list" aria-label="Registrations" className="flex flex-col gap-1">
          {endpoint.registrations.map((registration) => (
            <li key={registration.id} className="flex items-center gap-2 rounded-lg border border-zinc-800 px-3 py-1.5 text-[12px]">
              <span className="text-white/80">{registration.label}</span>
              <span className="text-white/40">{REGISTRATION_TYPE[registration.type] ?? registration.type}</span>
              <span className="ml-auto text-white/60">{registrationStatusLabel(registration)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
