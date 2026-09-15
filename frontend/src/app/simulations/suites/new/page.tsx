import { SuiteWizard } from "@/features/simulations/SuiteWizard";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function NewSuitePage() {
  hideIfUnbacked("/simulations/suites/new");
  return <SuiteWizard />;
}
