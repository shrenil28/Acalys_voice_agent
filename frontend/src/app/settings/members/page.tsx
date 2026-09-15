import { MembersView } from "@/features/settings/MembersView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function MembersPage() {
  hideIfUnbacked("/settings/members");
  return <MembersView />;
}
