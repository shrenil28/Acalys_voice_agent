import { describe, expect, it } from "vitest";
import { soundsLikeTransferCommitment } from "../../src/modules/runtime/handoff-speech-guard.js";

/*
 * Defence in depth only: correctness comes from the handoff call's stream position and configured
 * lifecycle messages. These pin what the guard catches and, as importantly, what it leaves alone.
 */
describe("the handoff transfer-commitment guard", () => {
  it.each([
    "I'm transferring you now.",
    "Let me connect you to billing.",
    "I'll put you through to our payments team.",
    "Passing you over to a specialist.",
    "You're being transferred now.",
    "You will be connected in a moment.",
    "I've connected you with billing.",
    "Routing you to support.",
  ])("catches a transfer commitment: %s", (text) => {
    expect(soundsLikeTransferCommitment(text)).toBe(true);
  });

  it.each([
    "One moment.",
    "Let me check who can best help with that.",
    "I can still help you here.",
    "Your payment went through.",
    "Thanks, I have your account open.",
  ])("leaves a neutral preamble alone: %s", (text) => {
    expect(soundsLikeTransferCommitment(text)).toBe(false);
  });
});
