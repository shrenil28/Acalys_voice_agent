import { MetricsView } from "@/features/metrics/MetricsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function MetricsPage() {
  hideIfUnbacked("/metrics");
  return <MetricsView />;
}
