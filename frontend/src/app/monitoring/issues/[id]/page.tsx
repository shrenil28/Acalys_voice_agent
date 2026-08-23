import { IssueDetailsView } from "@/features/monitoring/IssueDetailsView";

export default async function IssueDetailsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <IssueDetailsView monitorId={id} />;
}
