import { Suspense } from "react";
import { SuitesView } from "@/features/simulations/SuitesView";

export default function SuitesPage() {
  // The view reads `?suite=` to know which suite is open.
  return (
    <Suspense>
      <SuitesView />
    </Suspense>
  );
}
