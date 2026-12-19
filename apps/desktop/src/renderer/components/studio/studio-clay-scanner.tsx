import type { CSSProperties } from "react";
import { useReducedMotion } from "../../lib/useReducedMotion.ts";
import { cn } from "../../lib/utils.ts";

/**
 * Studio's "working" mark: a row of thin bars a clay light sweeps across and
 * back (the keyframes live in styles.css under `[data-clay-scanner]`). With
 * reduced motion it stands still, brightest in the middle. Decorative: the
 * words beside it say what is happening.
 */
export function StudioClayScanner({
  size = "md",
  bars = 7,
  className,
}: {
  readonly size?: "md" | "sm";
  readonly bars?: 5 | 7;
  readonly className?: string;
}) {
  const reducedMotion = useReducedMotion();
  const steps = 2 * bars - 2;
  const middle = (bars - 1) / 2;
  return (
    <span
      aria-hidden="true"
      data-clay-scanner=""
      data-static={reducedMotion ? "" : undefined}
      className={cn(
        "inline-flex shrink-0 items-center",
        size === "sm" ? "gap-[1.5px]" : "gap-[2px]",
        className,
      )}
    >
      {Array.from({ length: bars }, (_, index) => {
        // 35% clay at the ends up to 100% in the middle, for the still picture.
        const strength = Math.round(100 - (Math.abs(index - middle) / middle) * 65);
        const style: CSSProperties & Record<`--${string}`, string> = {
          "--scan-index": String(index),
          "--scan-steps": String(steps),
          "--scan-static": `color-mix(in oklab, var(--clay) ${strength}%, var(--scanner-track))`,
        };
        return (
          <span
            key={index}
            style={style}
            className={cn(
              "block rounded-full",
              size === "sm" ? "h-[8px] w-[2px]" : "h-[10px] w-[2.5px]",
            )}
          />
        );
      })}
    </span>
  );
}
