import {
  Progress as ProgressPrimitive,
  ProgressIndicator as ProgressIndicatorPrimitive,
  ProgressTrack as ProgressTrackPrimitive,
} from "@ui-sdk/react/progress";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (progress, progress-track,
// progress-indicator). Its root is the progressbar, with the value in
// `aria-valuenow`; the indicator is placed and sized by ui-sdk's own inline
// styles, as wide as the value. A `null` value is indeterminate.

type ProgressProps = Omit<ComponentProps<typeof ProgressPrimitive>, "className" | "children"> & {
  className?: string;
};

/**
 * A progress bar in shadcn's shape: a thin track and its filled part. Give
 * it a name (`aria-label` or `aria-labelledby`), and, when the percentage
 * says too little, `getValueLabel` for what screen readers hear.
 */
function Progress({ className, ...props }: ProgressProps) {
  return (
    <ProgressPrimitive className={cn("w-full", className)} {...props}>
      <ProgressTrackPrimitive className="relative h-1 w-full overflow-hidden rounded-full bg-primary/15">
        <ProgressIndicatorPrimitive className="absolute inset-y-0 rounded-full bg-primary transition-[width] motion-reduce:transition-none" />
      </ProgressTrackPrimitive>
    </ProgressPrimitive>
  );
}

export { Progress };
