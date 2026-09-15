import { NotifiersView } from "@/features/monitoring/NotifiersView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function NotifiersPage() {
  hideIfUnbacked("/monitoring/notifiers");
  return <NotifiersView />;
}
