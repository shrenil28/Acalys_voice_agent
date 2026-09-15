import { SuiteWizardLoader } from "@/features/simulations/SuiteWizardLoader";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default async function EditSuitePage({ params }: { params: Promise<{ id: string }> }) {
  hideIfUnbacked("/simulations/suites/[id]");
  const { id } = await params;
  return <SuiteWizardLoader suiteId={id} />;
}
