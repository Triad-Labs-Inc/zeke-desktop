import {
  Progress as ProgressPrimitive,
  ProgressIndicator as ProgressIndicatorPrimitive,
  ProgressTrack as ProgressTrackPrimitive,
} from "@ui-sdk/react/progress";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (progress, progress-track,
// progress-indicator). Its root is the progressbar, with the value in
// `aria-valuenow`; the indicator is placed and sized by ui-sdk's own inline
// styles, as wide as the value. A `null` value is indeterminate.

/**
 * The track. `tone: "overlay"` for a bar drawn over a picture, such as an
 * upload's along the bottom of a file tile: its track is the surface
 * colour, so it stays visible on any image. `tone: "clay"` for a copy of
 * Slack's history: a muted track filled with the logo's clay.
 */
const progressTrackVariants = cva("relative h-1 w-full overflow-hidden rounded-full", {
  variants: {
    tone: {
      default: "bg-primary/15",
      overlay: "bg-background",
      clay: "bg-muted",
    },
  },
  defaultVariants: { tone: "default" },
});

const progressIndicatorVariants = cva(
  "absolute inset-y-0 rounded-full transition-[width] motion-reduce:transition-none",
  {
    variants: {
      tone: { default: "bg-primary", overlay: "bg-primary", clay: "bg-clay" },
    },
    defaultVariants: { tone: "default" },
  },
);

type ProgressProps = Omit<ComponentProps<typeof ProgressPrimitive>, "className" | "children"> &
  VariantProps<typeof progressTrackVariants> & {
    className?: string;
  };

/**
 * A progress bar in shadcn's shape: a thin track and its filled part. Give
 * it a name (`aria-label` or `aria-labelledby`), and, when the percentage
 * says too little, `getValueLabel` for what screen readers hear.
 */
function Progress({ className, tone, ...props }: ProgressProps) {
  return (
    <ProgressPrimitive className={cn("w-full", className)} {...props}>
      <ProgressTrackPrimitive className={progressTrackVariants({ tone })}>
        <ProgressIndicatorPrimitive className={progressIndicatorVariants({ tone })} />
      </ProgressTrackPrimitive>
    </ProgressPrimitive>
  );
}

export { Progress, progressTrackVariants };
