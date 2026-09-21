import { Suspense } from "react";
import { InvitationResponseView } from "@/features/settings/InvitationResponseView";

export default function InvitationAcceptPage() {
  return (
    <Suspense>
      <InvitationResponseView />
    </Suspense>
  );
}
