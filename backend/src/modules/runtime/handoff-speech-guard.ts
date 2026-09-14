/**
 * Defence in depth for Squad handoff speech. Never the correctness mechanism.
 *
 * Correctness comes from the stream position of the handoff call and from configured lifecycle
 * messages: model words after the call never play, and success language only comes from the
 * `request-complete` message after the ownership commit. This guard only catches a model that
 * announces a transfer BEFORE it emits the call ("I'm transferring you now." then the call), which
 * position alone cannot see. A matching segment, and every one after it, is held until the stream
 * ends: released if no handoff was selected, discarded if one was.
 *
 * English only for now. A miss here is no worse than no guard; a false match only delays words
 * until the model finishes, and they still play when no handoff was selected.
 */
const TRANSFER_COMMITMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:transferr?(?:ing|ed)?|connect(?:ing|ed)?|put(?:ting)?|pass(?:ing|ed)?|hand(?:ing|ed)?|send(?:ing)?|sent|forward(?:ing|ed)?|rout(?:ing|ed)?)\s+you\b/i,
  /\byou(?:'re|\s+are|'ll\s+be|\s+will\s+be|\s+have\s+been|'ve\s+been)\s+(?:now\s+)?(?:being\s+)?(?:transferred|connected|put\s+through|passed|handed|forwarded|routed)\b/i,
  /\b(?:I'?ve|I\s+have|we'?ve|we\s+have)\s+(?:now\s+)?(?:transferred|connected|put\s+you|passed\s+you|handed\s+you)\b/i,
];

export function soundsLikeTransferCommitment(text: string): boolean {
  return TRANSFER_COMMITMENT_PATTERNS.some((pattern) => pattern.test(text));
}
