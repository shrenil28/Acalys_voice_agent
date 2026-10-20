/**
 * A SIP caller reached a room Acalys will not serve.
 *
 * A dispatch rule creates the room and the SIP participant the moment a carrier's INVITE matches,
 * before any worker looks at it. So when the worker then refuses -- no Call froze this room, or a
 * trunk-first caller was never admitted -- the caller is still in the room, on a connected or
 * ringing leg nobody will ever serve. Refusing the job alone leaves them there (and, for an
 * address-trusted carrier, lets anyone who can send SIP from that carrier's ranges hold rooms
 * open). The refusal therefore ends the room too.
 */
export class SipRoomNotAdmittedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SipRoomNotAdmittedError";
  }
}

/**
 * The caller in this room was handed to the number's fallback before any worker arrived.
 *
 * Deliberately NOT a `SipRoomNotAdmittedError`: that one ends the room, and ending it now could cut
 * the caller off while the carrier is still taking them to the fallback. A worker that gets this
 * leaves without joining and without touching the room; the room is released with the Call.
 */
export class SipRoomHandedOffError extends Error {
  constructor() {
    super("The caller in this room was handed to the number's fallback.");
    this.name = "SipRoomHandedOffError";
  }
}

/**
 * End the room of a refused SIP job: deleting it disconnects every participant, which hangs up the
 * SIP leg (a ringing one is rejected, so the carrier sees an unanswered attempt). Only an error
 * that says the room was not admitted ends anything -- an infrastructure fault says nothing about
 * the caller, and must not hang up a legitimate one. Never throws: the refusal is what matters.
 */
export async function endUnadmittedSipRoom(
  error: unknown,
  roomName: string,
  deleteRoom: (roomName: string) => Promise<void>,
): Promise<boolean> {
  if (!(error instanceof SipRoomNotAdmittedError) || roomName === "") return false;
  try {
    await deleteRoom(roomName);
    return true;
  } catch {
    return false;
  }
}
