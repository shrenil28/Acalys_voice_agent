import { Suspense } from "react";
import { AssistantsView } from "@/features/assistants/AssistantsView";

export default function AssistantsPage() {
  // The view reads `?assistant=` for deep links from the Logs table, which needs
  // a Suspense boundary around the search-param read.
  return (
    <Suspense>
      <AssistantsView />
    </Suspense>
  );
}
