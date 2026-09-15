import { EvalEditorView } from "@/features/evals/EvalEditorView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default async function EditEvalPage({ params }: { params: Promise<{ id: string }> }) {
  hideIfUnbacked("/evals/[id]/edit");
  const { id } = await params;
  return <EvalEditorView evaluationId={id} />;
}
