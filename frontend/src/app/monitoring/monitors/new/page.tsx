import { MonitorEditorView } from "@/features/monitoring/MonitorEditorView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function NewMonitorPage() {
  hideIfUnbacked("/monitoring/monitors/new");
  return <MonitorEditorView />;
}
