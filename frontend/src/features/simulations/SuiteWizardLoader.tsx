"use client";

/**
 * Waits for storage before mounting the wizard: on the first client render the
 * store still reads empty, and seeding the form from that would show a blank
 * suite for one that exists.
 */

import { useSimulationSuites } from "@/features/simulations/use-simulation-suites";
import { SuiteWizard } from "./SuiteWizard";

export function SuiteWizardLoader({ suiteId }: { suiteId: string }) {
  const { suites, hydrated } = useSimulationSuites();

  if (!hydrated) return <div className="h-full w-full bg-neutral-900" />;

  const suite = suites.find((s) => s.id === suiteId);
  if (!suite) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-neutral-900 text-sm text-white/50">
        That suite no longer exists.
      </div>
    );
  }

  return <SuiteWizard key={suite.updatedAt} suite={suite} />;
}
