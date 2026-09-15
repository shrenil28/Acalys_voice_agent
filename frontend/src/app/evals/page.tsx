import { EvalsView } from "@/features/evals/EvalsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function EvalsPage() {
  hideIfUnbacked("/evals");
  return <EvalsView />;
}
