"use client";

import { useEffect, useRef, useState } from "react";
import { GripHorizontal, Loader2, Mic, MicOff, PhoneOff, Volume2 } from "lucide-react";
import { Room, RoomEvent, Track, type RemoteTrack } from "livekit-client";
import type { WebRuntimeAdmission } from "@/lib/api/calls";

export function ActiveCallModal({
  isOpen,
  assistant,
  admission,
  callId,
  onClose,
}: {
  isOpen: boolean;
  assistant: { name: string };
  admission: WebRuntimeAdmission | null;
  callId: string | null;
  onClose: () => void;
}) {
  const roomRef = useRef<Room | null>(null);
  const audioRoot = useRef<HTMLDivElement>(null);
  const [seconds, setSeconds] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [status, setStatus] = useState<"connecting" | "connected" | "failed">("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isOpen || !admission) return;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    const attach = (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Audio && audioRoot.current) audioRoot.current.appendChild(track.attach());
    };
    room.on(RoomEvent.TrackSubscribed, attach);
    room.on(RoomEvent.Disconnected, () => setStatus("failed"));
    void room.connect(admission.serverUrl, admission.participantToken)
      .then(async () => {
        await room.localParticipant.setMicrophoneEnabled(true);
        setStatus("connected");
      })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : "Could not connect to the call room.");
        setStatus("failed");
      });
    return () => {
      room.off(RoomEvent.TrackSubscribed, attach);
      void room.disconnect();
      roomRef.current = null;
    };
  }, [admission, isOpen]);

  useEffect(() => {
    if (!isOpen || status !== "connected") return;
    const timer = globalThis.setInterval(() => setSeconds((value) => value + 1), 1_000);
    return () => globalThis.clearInterval(timer);
  }, [isOpen, status]);

  if (!isOpen || !admission) return null;
  const formatTime = (total: number) => `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

  const toggleMute = async () => {
    const muted = !isMuted;
    setIsMuted(muted);
    await roomRef.current?.localParticipant.setMicrophoneEnabled(!muted);
  };
  const end = () => {
    void roomRef.current?.disconnect();
    onClose();
  };

  return (
    <div className="fixed bottom-6 right-6 z-[95] w-80 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/95 text-zinc-100 shadow-2xl backdrop-blur-md">
      <div ref={audioRoot} className="hidden" />
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950/60 px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400"><GripHorizontal className="h-3.5 w-3.5" /><span>Web call</span></div>
        <span className="max-w-32 truncate font-mono text-[9px] text-white/30" title={callId ?? undefined}>{callId}</span>
      </div>
      <div className="flex items-center justify-between p-4">
        <div className="flex items-center gap-3">
          <div className="relative flex h-10 w-10 items-center justify-center rounded-full border border-teal-500/30 bg-teal-500/10 text-teal-400">
            {status === "connecting" ? <Loader2 className="h-5 w-5 animate-spin" /> : <Volume2 className="h-5 w-5" />}
          </div>
          <div><h4 className="text-sm font-semibold text-white">{assistant.name}</h4><div className="mt-0.5 flex items-center gap-2"><span className="font-mono text-xs text-teal-400">{formatTime(seconds)}</span><span className="text-[10px] uppercase tracking-wider text-zinc-500">{status}</span></div></div>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" disabled={status !== "connected"} onClick={() => void toggleMute()} className={`rounded-lg p-2 ${isMuted ? "border border-red-500/30 bg-red-500/20 text-red-400" : "bg-zinc-800 text-zinc-300"}`} title={isMuted ? "Unmute microphone" : "Mute microphone"}>{isMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}</button>
          <button type="button" onClick={end} className="rounded-lg bg-red-500 p-2 text-white hover:bg-red-600" title="End web call"><PhoneOff className="h-4 w-4" /></button>
        </div>
      </div>
      {error ? <p role="alert" className="border-t border-red-500/20 bg-red-500/10 px-4 py-2 text-xs text-red-200">{error}</p> : null}
    </div>
  );
}
