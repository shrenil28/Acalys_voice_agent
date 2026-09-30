import { describe, expect, it, vi } from "vitest";
import { endUnadmittedSipRoom, SipRoomNotAdmittedError } from "../../src/modules/calls/inbound/sip-room-refusal.js";

describe("ending the room of a refused SIP job", () => {
  it("deletes the room when the job was refused because no call was admitted there", async () => {
    const deleteRoom = vi.fn(async () => undefined);
    await expect(endUnadmittedSipRoom(new SipRoomNotAdmittedError("No inbound call froze this room."), "room-x", deleteRoom)).resolves.toBe(true);
    expect(deleteRoom).toHaveBeenCalledExactlyOnceWith("room-x");
  });

  it("leaves a caller alone when the failure says nothing about them", async () => {
    const deleteRoom = vi.fn(async () => undefined);
    for (const error of [new Error("database unavailable"), new TypeError("x"), "boom", null, undefined]) {
      await expect(endUnadmittedSipRoom(error, "room-x", deleteRoom)).resolves.toBe(false);
    }
    expect(deleteRoom).not.toHaveBeenCalled();
  });

  it("does nothing without a room name, and never lets a failed delete replace the refusal", async () => {
    const deleteRoom = vi.fn(async () => { throw new Error("livekit down"); });
    await expect(endUnadmittedSipRoom(new SipRoomNotAdmittedError("x"), "", deleteRoom)).resolves.toBe(false);
    expect(deleteRoom).not.toHaveBeenCalled();
    await expect(endUnadmittedSipRoom(new SipRoomNotAdmittedError("x"), "room-y", deleteRoom)).resolves.toBe(false);
    expect(deleteRoom).toHaveBeenCalledOnce();
  });
});
