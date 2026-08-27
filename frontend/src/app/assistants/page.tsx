import { Suspense } from "react";
import { AssistantsView } from "@/features/assistants/AssistantsView";

export default function AssistantsPage() {
  // No id in the path: the view selects an Assistant and replaces the URL with
  // `/assistants/<id>`, so this address is an entry point rather than a resting
  // place. It still honours the older `?assistant=` deep link, which needs a
  // Suspense boundary around the search-param read.
  return (
    <Suspense>
      <AssistantsView />
    </Suspense>
  );
}
