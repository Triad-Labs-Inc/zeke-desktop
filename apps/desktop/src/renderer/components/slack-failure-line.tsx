import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

/**
 * Why an action of Settings › Slack failed, where it was taken (a row, the
 * workspace's menu, a person of the People tab), with Try again.
 */
export function FailureLine({
  text,
  onTryAgain,
  className,
}: {
  text: string;
  onTryAgain: () => void;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      <p role="alert" className="text-[13px]/[18px] text-destructive">
        {text}
      </p>
      <Button variant="row-action" size="inline" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}
