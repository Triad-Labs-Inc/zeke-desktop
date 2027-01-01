import type { Waiting } from "../../lib/useWaiting.ts";

/** Says that something is being saved; `isQuiet` where a button already shows it. */
export function SavingStatus({
  waiting,
  isQuiet = false,
}: {
  waiting: Waiting;
  isQuiet?: boolean;
}) {
  return (
    <span
      role="status"
      className={isQuiet && waiting !== "slow" ? "sr-only" : "text-detail text-muted-foreground"}
    >
      {waiting === null
        ? ""
        : waiting === "saving"
          ? "Saving…"
          : // Nobody knows yet whether it was kept, so it says neither.
            "Still saving. You can leave, and look here later whether it was kept."}
    </span>
  );
}
