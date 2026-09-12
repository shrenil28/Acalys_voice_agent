import { Suspense } from "react";
import { CampaignWizard } from "@/features/campaigns/CampaignWizard";

/**
 * The wizard reads `?duplicateFrom=` with `useSearchParams`, which a statically prerendered
 * route may not do outside a Suspense boundary -- the production build fails outright, while
 * `next dev` renders on demand and appears to work. Without this the break would only show up
 * in CI or a deploy.
 */
export default function NewCampaignPage() {
  return (
    <Suspense fallback={<div className="h-full w-full bg-neutral-900" />}>
      <CampaignWizard />
    </Suspense>
  );
}
