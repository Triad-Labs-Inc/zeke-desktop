import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

/**
 * Why an action of Settings › Slack failed, where it was taken (a row, the
 * workspace's menu, a member of the Members tab), with Try again when
 * `onTryAgain` is given: one that cannot succeed again has none. Announced
 * (`role="alert"`) only with `announce`, which the place that draws it
 * takes from `useAnnouncedLine` (`lib/useAnnouncedLine.ts`): a failure that
 * appears while the page is shown, never one already there when it opens.
 */
export function FailureLine({
  text,
  announce,
  onTryAgain,
  className,
}: {
  text: string;
  announce: boolean;
  onTryAgain?: (() => void) | undefined;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      <p role={announce ? "alert" : undefined} className="text-[13px]/[18px] text-destructive">
        {text}
      </p>
      {onTryAgain === undefined ? null : (
        <Button variant="row-action" size="inline" onClick={onTryAgain}>
          Try again
        </Button>
      )}
    </div>
  );
}
