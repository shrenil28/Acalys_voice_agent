import { IntegrationsView } from "@/features/settings/IntegrationsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function IntegrationsPage() {
  hideIfUnbacked("/settings/integrations");
  return <IntegrationsView />;
}
