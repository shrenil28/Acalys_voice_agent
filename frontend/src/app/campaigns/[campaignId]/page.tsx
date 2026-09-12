import { CampaignDetailView } from "@/features/campaigns/CampaignDetailView";

export default async function CampaignDetailPage({
  params,
}: {
  params: Promise<{ campaignId: string }>;
}) {
  const { campaignId } = await params;
  return <CampaignDetailView campaignId={campaignId} />;
}
