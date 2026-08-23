import { SquadsProvider } from "@/features/squads/SquadsProvider";

export default function SquadsLayout({ children }: { children: React.ReactNode }) {
  return <SquadsProvider>{children}</SquadsProvider>;
}
