import { BoardsView } from "@/features/boards/BoardsView";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

export default function BoardsPage() {
  hideIfUnbacked("/reporting/boards");
  return <BoardsView />;
}
