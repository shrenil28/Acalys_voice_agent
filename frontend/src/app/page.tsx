"use client";

import { useState } from "react";
import { ComposerMain } from "@/features/shell/ComposerMain";
import { ThreadsPanel, Thread } from "@/features/shell/ThreadsPanel";

export default function Home() {
  const [threadsPanelVisible, setThreadsPanelVisible] = useState(true);
  const [activeThreadTitle, setActiveThreadTitle] = useState<string | null>(null);

  return (
    <div className="flex h-full w-full overflow-hidden">
      {threadsPanelVisible && (
        <ThreadsPanel
          onSelectThread={(thread: Thread | null) => setActiveThreadTitle(thread?.title ?? null)}
        />
      )}
      <ComposerMain
        threadsPanelVisible={threadsPanelVisible}
        onToggleThreadsPanel={() => setThreadsPanelVisible((v) => !v)}
        activeThreadTitle={activeThreadTitle}
        onFirstMessage={(text) => setActiveThreadTitle(text)}
        onNewChat={() => setActiveThreadTitle(null)}
        onDeleteActiveThread={() => setActiveThreadTitle(null)}
      />
    </div>
  );
}
