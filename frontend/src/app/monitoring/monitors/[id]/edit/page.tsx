import { MonitorEditorView } from "@/features/monitoring/MonitorEditorView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default async function EditMonitorPage({ params }: { params: Promise<{ id: string }> }) {
  hideIfUnbacked("/monitoring/monitors/[id]/edit");
  const { id } = await params;
  return <MonitorEditorView monitorId={id} />;
}
