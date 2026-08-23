"use client";

import { ToolsContext, useToolsStore } from "@/features/tools/use-tools";

/** Shares one tool store between the list route and the detail route. */
export function ToolsProvider({ children }: { children: React.ReactNode }) {
  const store = useToolsStore();
  return <ToolsContext.Provider value={store}>{children}</ToolsContext.Provider>;
}
