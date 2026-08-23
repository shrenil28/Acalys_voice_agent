import { SquadCanvasView } from "@/features/squads/SquadCanvasView";

export default async function SquadCanvasPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SquadCanvasView squadId={id} />;
}
