import { EvalRunsView } from "@/features/evals/EvalRunsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function EvalRunsPage() {
  hideIfUnbacked("/evals/runs");
  return <EvalRunsView />;
}
