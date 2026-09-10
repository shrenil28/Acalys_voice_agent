import { describe, expect, it } from "vitest";
import { isFrozenRoom, isSipParticipant } from "../../src/modules/calls/inbound/sip-participant.js";

/**
 * Recognising the other half of the bridge.
 *
 * `active` is supposed to prove the caller's SIP leg and the runtime worker are both in the
 * room the Call froze. The worker knows about itself; these two predicates are how it
 * establishes the rest, and each of them is the difference between evidence and a guess.
 */

describe("recognising the caller's SIP leg", () => {
  it("accepts LiveKit's structured participant kind", () => {
    expect(isSipParticipant({ kind: 3 })).toBe(true);
  });

  it("accepts the SIP attributes the dispatch rule populates from the INVITE", () => {
    // Presence is the signal. The value is call metadata and is never compared with anything.
    expect(isSipParticipant({ attributes: { "sip.callID": "abc123" } })).toBe(true);
  });

  it("refuses a participant that is neither", () => {
    // Requiring nothing would let any participant count as evidence, and `active` would then
    // mean "somebody joined" rather than "the caller did".
    expect(isSipParticipant({})).toBe(false);
    expect(isSipParticipant({ kind: 0 })).toBe(false);
    expect(isSipParticipant({ attributes: {} })).toBe(false);
    expect(isSipParticipant({ attributes: { "sip.callID": "" } })).toBe(false);
    expect(isSipParticipant({ kind: 1, attributes: { "sip.trunkID": "ST_1" } })).toBe(false);
  });
});

describe("being in the room the Call actually froze", () => {
  it("accepts only an exact match", () => {
    // A worker dispatched into the wrong room would report a call live that has no caller in
    // it, and both halves would look individually healthy while it did.
    expect(isFrozenRoom("8ad6d53b-aaaa-4bbb-8ccc-ddddeeeeffff", "8ad6d53b-aaaa-4bbb-8ccc-ddddeeeeffff")).toBe(true);
    expect(isFrozenRoom("8ad6d53b-aaaa-4bbb-8ccc-ddddeeeefff0", "8ad6d53b-aaaa-4bbb-8ccc-ddddeeeeffff")).toBe(false);
  });

  it("treats an absent room name as no evidence at all", () => {
    expect(isFrozenRoom("", "")).toBe(false);
    expect(isFrozenRoom("", "8ad6d53b-aaaa-4bbb-8ccc-ddddeeeeffff")).toBe(false);
  });
});
