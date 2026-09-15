import { EvalEditorView } from "@/features/evals/EvalEditorView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function NewEvalPage() {
  hideIfUnbacked("/evals/new");
  return <EvalEditorView />;
}
