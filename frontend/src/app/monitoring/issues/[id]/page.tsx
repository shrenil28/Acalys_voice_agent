import { IssueDetailsView } from "@/features/monitoring/IssueDetailsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default async function IssueDetailsPage({ params }: { params: Promise<{ id: string }> }) {
  hideIfUnbacked("/monitoring/issues/[id]");
  const { id } = await params;
  return <IssueDetailsView monitorId={id} />;
}
