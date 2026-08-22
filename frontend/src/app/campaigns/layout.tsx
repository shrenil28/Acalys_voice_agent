import { SquadsProvider } from "@/features/squads/SquadsProvider";

/**
 * The wizard's "Who makes the calls" picker can select a squad, and the squads
 * store is context-based — so this segment provides it the same way
 * `app/squads/layout.tsx` does.
 */
export default function CampaignsLayout({ children }: { children: React.ReactNode }) {
  return <SquadsProvider>{children}</SquadsProvider>;
}
