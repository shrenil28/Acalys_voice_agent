import { EvalEditorView } from "@/features/evals/EvalEditorView";

export default async function EditEvalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <EvalEditorView evaluationId={id} />;
}
