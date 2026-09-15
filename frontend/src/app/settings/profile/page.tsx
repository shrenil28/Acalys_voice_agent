import { ProfileView } from "@/features/settings/ProfileView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function ProfilePage() {
  hideIfUnbacked("/settings/profile");
  return <ProfileView />;
}
