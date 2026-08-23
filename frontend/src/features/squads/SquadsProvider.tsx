"use client";

import { SquadsContext, useSquadsStore } from "@/features/squads/use-squads";

/** Shares one squad store between the list route and the canvas route. */
export function SquadsProvider({ children }: { children: React.ReactNode }) {
  const store = useSquadsStore();
  return <SquadsContext.Provider value={store}>{children}</SquadsContext.Provider>;
}
