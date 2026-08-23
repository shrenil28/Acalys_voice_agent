import type { CallStatus } from "./call.types.js";

const ALLOWED: Readonly<Record<CallStatus, readonly CallStatus[]>> = {
  scheduled: ["queued", "ended"],
  queued: ["ringing", "in-progress", "ended"],
  ringing: ["in-progress", "ended"],
  "in-progress": ["forwarding", "ended"],
  forwarding: ["in-progress", "ended"],
  ended: [],
};

export function canTransitionCall(from: CallStatus, to: CallStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function assertCallTransition(from: CallStatus, to: CallStatus): void {
  if (!canTransitionCall(from, to)) throw new Error(`Invalid call status transition ${from} -> ${to}`);
}
