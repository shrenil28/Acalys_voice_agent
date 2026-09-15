import { SimulationRunsView } from "@/features/simulations/SimulationRunsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function SimulationRunsPage() {
  hideIfUnbacked("/simulations/runs");
  return <SimulationRunsView />;
}
