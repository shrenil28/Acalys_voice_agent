/**
 * Whether the participant that joined is the caller's SIP leg.
 *
 * `active` is supposed to prove the inbound SIP participant and the runtime worker are both in
 * the frozen room. The worker knows about itself; this is how it recognises the other half.
 *
 * Pure, and deliberately tolerant of BOTH signals LiveKit offers. `kind` is the structured
 * answer and `sip.*` attributes are the ones the dispatch rule populates from the INVITE;
 * requiring both would make a version that stopped setting one look like an absent caller, and
 * requiring neither would let any participant at all count as evidence.
 */

/** LiveKit's `ParticipantKind.SIP`. Pinned as a literal rather than imported, because this file
 * is pure and must stay usable from a test that has no LiveKit runtime. */
const PARTICIPANT_KIND_SIP = 3;

export type ObservedParticipant = {
  readonly kind?: number | undefined;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
};

export function isSipParticipant(participant: ObservedParticipant): boolean {
  if (participant.kind === PARTICIPANT_KIND_SIP) return true;
  const attributes = participant.attributes ?? {};
  // Set by LiveKit from the INVITE when a SIP participant is created. Presence is the signal;
  // the VALUES are call metadata and are never compared against anything here.
  return typeof attributes["sip.callID"] === "string" && attributes["sip.callID"] !== "";
}

/**
 * Whether the worker is in the room this Call actually froze.
 *
 * Checked rather than assumed. A worker dispatched into the wrong room would otherwise report
 * a call live that has no caller in it, which is the failure `active` exists to rule out --
 * and it is silent, because both halves are individually healthy.
 */
export function isFrozenRoom(observedRoomName: string, frozenRoomName: string): boolean {
  return observedRoomName !== "" && observedRoomName === frozenRoomName;
}
