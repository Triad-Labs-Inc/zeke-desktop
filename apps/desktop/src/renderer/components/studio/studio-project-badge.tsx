import { studioProjectMonogram, studioProjectTintClass } from "../../lib/studioProjects.ts";
import { cn } from "../../lib/utils.ts";

const sizeClasses = {
  sm: "size-[18px] rounded-[5px] text-[9px]",
  md: "size-6 rounded-md text-[10.5px]",
  lg: "size-10 rounded-lg text-[15px]",
} as const;

/** A project's two-letter monogram on its warm tint. Decorative: the name sits beside it. */
export function StudioProjectBadge({
  name,
  tintIndex,
  size = "sm",
  className,
}: {
  readonly name: string;
  readonly tintIndex: number;
  readonly size?: keyof typeof sizeClasses;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-project-badge=""
      className={cn(
        "flex shrink-0 items-center justify-center font-display leading-none font-extrabold text-foreground",
        sizeClasses[size],
        studioProjectTintClass(tintIndex),
        className,
      )}
    >
      {studioProjectMonogram(name)}
    </span>
  );
}
