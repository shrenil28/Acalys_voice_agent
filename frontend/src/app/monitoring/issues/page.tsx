import { IssuesView } from "@/features/monitoring/IssuesView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function IssuesPage() {
  hideIfUnbacked("/monitoring/issues");
  return <IssuesView />;
}
