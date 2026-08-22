"use client";

import { useEffect, useState } from "react";
import { Mic, MicOff, PhoneOff, MessageSquare, Volume2, GripHorizontal } from "lucide-react";
import { AcalysAssistant } from "@/types/acalys-assistant";

type ActiveCallModalProps = {
  isOpen: boolean;
  assistant: AcalysAssistant;
  onClose: () => void;
};

export function ActiveCallModal({ isOpen, assistant, onClose }: ActiveCallModalProps) {
  const [seconds, setSeconds] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const [userResponded, setUserResponded] = useState(false);

  useEffect(() => {
    if (!isOpen) return;

    const timer = setInterval(() => {
      setSeconds((prev) => prev + 1);
    }, 1000);

    const timeout = setTimeout(() => {
      setUserResponded(true);
    }, 5000);

    return () => {
      clearInterval(timer);
      clearTimeout(timeout);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const messages: { role: "assistant" | "user"; text: string }[] = [
    {
      role: "assistant",
      text: assistant.model.firstMessage || `Hello! This is ${assistant.name}. How can I assist you today?`,
    },
    ...(userResponded
      ? [{ role: "user" as const, text: "Hi! I'd like to ask a quick question about your available scheduling slots." }]
      : []),
  ];

  const formatTime = (totalSeconds: number) => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  };

  return (
    <div className="fixed bottom-6 right-6 z-50 w-80 bg-zinc-900/95 border border-zinc-800 backdrop-blur-md rounded-xl shadow-2xl overflow-hidden text-zinc-100 animate-in fade-in slide-in-from-bottom-4 duration-200">
      {/* Top Drag/Header Bar */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800 bg-zinc-950/60 select-none">
        <div className="flex items-center gap-1.5 text-zinc-400 text-xs font-semibold tracking-wider uppercase">
          <GripHorizontal className="w-3.5 h-3.5" />
          <span>Active Web Call</span>
        </div>
        <button
          type="button"
          onClick={() => setShowTranscript(!showTranscript)}
          className={`p-1 rounded text-xs transition-colors ${
            showTranscript ? "text-teal-400 bg-teal-500/10" : "text-zinc-400 hover:text-white"
          }`}
          title="Toggle Call Transcript"
        >
          <MessageSquare className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Main Status Area */}
      <div className="p-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          {/* Animated Waveform Icon */}
          <div className="w-10 h-10 rounded-full bg-teal-500/10 border border-teal-500/30 flex items-center justify-center text-teal-400 relative">
            <Volume2 className="w-5 h-5 animate-pulse" />
            <span className="absolute -top-0.5 -right-0.5 flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-teal-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-teal-500"></span>
            </span>
          </div>

          <div>
            <h4 className="text-sm font-semibold text-white leading-tight">{assistant.name}</h4>
            <div className="flex items-center gap-2 mt-0.5">
              <span className="text-xs font-mono text-teal-400">{formatTime(seconds)}</span>
              <span className="text-[10px] text-zinc-500 uppercase tracking-wider">• Live Audio</span>
            </div>
          </div>
        </div>

        {/* Call Controls */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setIsMuted(!isMuted)}
            className={`p-2 rounded-lg transition-colors ${
              isMuted
                ? "bg-red-500/20 text-red-400 border border-red-500/30"
                : "bg-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-700"
            }`}
            title={isMuted ? "Unmute Microphone" : "Mute Microphone"}
          >
            {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg bg-red-500 hover:bg-red-600 text-white shadow-lg transition-colors"
            title="End Web Call"
          >
            <PhoneOff className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Transcript Drawer */}
      {showTranscript && (
        <div className="border-t border-zinc-800 bg-zinc-950/80 p-3 max-h-48 overflow-y-auto space-y-2 text-xs">
          {messages.map((msg, i) => (
            <div
              key={i}
              className={`p-2 rounded-lg ${
                msg.role === "assistant"
                  ? "bg-teal-500/10 border border-teal-500/20 text-teal-100 ml-0 mr-4"
                  : "bg-zinc-800 text-zinc-200 ml-4 mr-0"
              }`}
            >
              <div className="font-semibold text-[10px] uppercase mb-0.5 opacity-60">
                {msg.role === "assistant" ? assistant.name : "User"}
              </div>
              <p>{msg.text}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
