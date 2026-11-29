import { cn } from "../lib/utils.ts";

/**
 * The logo's clay dot that says an update is ready or available, beside the
 * account menu's avatar and the Settings list's Updates. Only for the eye:
 * whoever shows it also puts its words (`updateBadgeOf`) in the name of
 * what it sits on.
 */
export function UpdateDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("block size-2.5 shrink-0 rounded-full bg-clay", className)}
    />
  );
}
