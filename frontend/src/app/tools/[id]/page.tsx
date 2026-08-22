import { ToolsView } from "@/features/tools/ToolsView";

export default async function ToolDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ToolsView selectedId={id} />;
}
