import { SuiteWizardLoader } from "@/features/simulations/SuiteWizardLoader";

export default async function EditSuitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SuiteWizardLoader suiteId={id} />;
}
