import { ToolsProvider } from "@/features/tools/ToolsProvider";

export default function ToolsLayout({ children }: { children: React.ReactNode }) {
  return <ToolsProvider>{children}</ToolsProvider>;
}
