"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { messagesApi, type SmsMessage } from "@/lib/api/messages";
import { messageOf } from "@/lib/api/client";

/**
 * The newest texts on one number (T7 4b): what was sent and received, and what became of each.
 *
 * States and failure codes come from Acalys' closed vocabulary, so each has a sentence; a code
 * nobody wrote one for reads as a truthful generic and is never shown raw. A body cleared at the
 * retention window says so instead of looking empty.
 */
const STATES: Record<SmsMessage["state"], { label: string; tone: "pending" | "ready" | "error" | "neutral" }> = {
  requested: { label: "Sending", tone: "pending" },
  outcome_unknown: { label: "Not confirmed", tone: "pending" },
  queued: { label: "Queued", tone: "pending" },
  sent: { label: "Sent", tone: "ready" },
  delivered: { label: "Delivered", tone: "ready" },
  undelivered: { label: "Not delivered", tone: "error" },
  failed: { label: "Failed", tone: "error" },
  received: { label: "Received", tone: "neutral" },
};

const TONE = { pending: "text-amber-300", ready: "text-teal-300", error: "text-rose-300", neutral: "text-white/60" } as const;

const FAILURES: Record<string, string> = {
  recipient_opted_out: "The recipient has opted out of texts.",
  invalid_recipient: "The number cannot receive texts.",
  recipient_unreachable: "The recipient could not be reached.",
  recipient_blocked: "The recipient's carrier blocked it.",
  country_not_permitted: "Your Twilio account cannot text this country.",
  sender_not_capable: "This number cannot send texts.",
  sender_not_registered: "The sender is not registered (US A2P 10DLC or toll-free verification).",
  carrier_filtered: "The carrier filtered it as unwanted.",
  carrier_credentials_unavailable: "The number's provider credentials could not be used.",
  compliance_blocked: "Stopped before sending by your organization's messaging controls (a registration or a recipient's consent changed).",
};

export function failureSentence(message: Pick<SmsMessage, "state" | "failureCode">): string | null {
  if (message.state === "outcome_unknown") return "Twilio did not answer, so Acalys did not resend it; a delivery report will settle it.";
  if (message.state !== "failed" && message.state !== "undelivered") return null;
  return (message.failureCode && FAILURES[message.failureCode]) || "The text could not be delivered.";
}

/** The carrier's charge in its own currency; nothing until it has priced the text. */
export function priceLabel(price: SmsMessage["price"] | undefined): string | null {
  if (!price || price.state !== "priced" || price.micros === null || !price.currency) return null;
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: price.currency, maximumFractionDigits: 4 })
      .format(price.micros / 1_000_000);
  } catch {
    return null;
  }
}

export function NumberMessages({ phoneNumberId }: { phoneNumberId: string }) {
  const [messages, setMessages] = useState<SmsMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    messagesApi.listForNumber(phoneNumberId, controller.signal).then((page) => {
      if (!controller.signal.aborted) { setMessages(page.items); setError(null); }
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(messageOf(cause));
    });
    return () => controller.abort();
  }, [phoneNumberId]);

  return (
    <div>
      {error ? <p role="alert" className="text-xs text-rose-300">{error}</p> : null}
      {messages && messages.length === 0 ? <p className="text-xs text-white/45">No texts yet.</p> : null}
      {messages && messages.length > 0 ? (
        <ul role="list" className="flex flex-col gap-2">
          {messages.map((message) => {
            const state = STATES[message.state] ?? STATES.failed;
            const failure = failureSentence(message);
            return (
              <li key={message.id} className="rounded-lg border border-zinc-800 px-3 py-2">
                <div className="flex items-center gap-2 text-[11px] text-white/50">
                  <span>{message.direction === "outbound" ? `To ${message.to}` : `From ${message.from}`}</span>
                  {message.source === "tool" ? <span className="rounded bg-white/5 px-1.5">Assistant</span> : null}
                  <span className={cn("ml-auto", TONE[state.tone])}>{state.label}</span>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-[13px] text-white/90">
                  {message.bodyPurged ? <span className="italic text-white/40">Text cleared after the retention period.</span> : message.body}
                </p>
                {failure ? <p className="mt-1 text-[11px] text-rose-300/90">{failure}</p> : null}
                <p className="mt-1 text-[11px] text-white/35">
                  {new Date(message.createdAt).toLocaleString()}
                  {priceLabel(message.price) ? ` · ${priceLabel(message.price)}` : ""}
                </p>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
