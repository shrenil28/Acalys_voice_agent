import { Suspense } from "react";
import { SuitesView } from "@/features/simulations/SuitesView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function SuitesPage() {
  hideIfUnbacked("/simulations/suites");
  // The view reads `?suite=` to know which suite is open.
  return (
    <Suspense>
      <SuitesView />
    </Suspense>
  );
}
