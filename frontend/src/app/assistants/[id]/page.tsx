import { Suspense } from "react";
import { AssistantsView } from "@/features/assistants/AssistantsView";

/**
 * One Assistant, addressed by id.
 *
 * The editor is the same view the list route renders; only the initial selection differs.
 * A path segment rather than a query parameter because an Assistant is a resource, addressed
 * the way `/squads/[id]` and `/tools/[id]` already address theirs -- and it is what the Squad
 * canvas's "Edit Assistant" link has pointed at all along, against a route that did not exist.
 */
export default async function AssistantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <Suspense>
      <AssistantsView assistantId={id} />
    </Suspense>
  );
}
