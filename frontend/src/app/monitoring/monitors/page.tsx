import { MonitorsView } from "@/features/monitoring/MonitorsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function MonitorsPage() {
  hideIfUnbacked("/monitoring/monitors");
  return <MonitorsView />;
}
