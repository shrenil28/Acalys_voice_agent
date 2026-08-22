import { Suspense } from "react";
import { LogsView } from "@/features/logs/LogsView";

export const dynamic = "force-dynamic";

export default function LogsPage() {
  return (
    <Suspense fallback={<div className="flex h-full w-full items-center justify-center bg-neutral-900 text-white/50">Loading logs...</div>}>
      <LogsView />
    </Suspense>
  );
}
