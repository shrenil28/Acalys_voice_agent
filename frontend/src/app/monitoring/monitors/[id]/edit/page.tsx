import { MonitorEditorView } from "@/features/monitoring/MonitorEditorView";

export default async function EditMonitorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <MonitorEditorView monitorId={id} />;
}
