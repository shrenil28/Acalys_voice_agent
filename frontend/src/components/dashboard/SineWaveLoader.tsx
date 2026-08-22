import { cn } from "@/lib/utils";

type SineWaveLoaderProps = {
  className?: string;
  dotClassName?: string;
  fullScreen?: boolean;
};

export function SineWaveLoader({
  className,
  dotClassName,
  fullScreen = true,
}: SineWaveLoaderProps) {
  const dots = (
    <div className={cn("inline-flex items-center gap-1.5", className)}>
      <span className={cn("h-2 w-2 rounded-full bg-zinc-400 sine-dot-1", dotClassName)} />
      <span className={cn("h-2 w-2 rounded-full bg-zinc-400 sine-dot-2", dotClassName)} />
      <span className={cn("h-2 w-2 rounded-full bg-zinc-400 sine-dot-3", dotClassName)} />
    </div>
  );

  if (fullScreen) {
    return (
      <div className="flex h-full w-full min-h-[300px] flex-1 items-center justify-center bg-neutral-950">
        {dots}
      </div>
    );
  }

  return dots;
}
