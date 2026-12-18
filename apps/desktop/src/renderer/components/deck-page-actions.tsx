import { HistoryIcon } from "lucide-react";
import { cn } from "../lib/utils.ts";

/**
 * The right of a deck's header, after its faces and save word (B7, B15):
 * History, for who may edit it (`onHistory`; viewers and commenters never
 * see it), as a sheet's and a doc's.
 */
export function DeckHeaderActions({
  historyOpen,
  onHistory,
}: {
  historyOpen: boolean;
  /** Opens or closes the History; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
}) {
  return onHistory === null ? null : (
    <button
      type="button"
      aria-pressed={historyOpen}
      onClick={onHistory}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[13px]/5 font-medium text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
        historyOpen && "bg-muted text-foreground",
      )}
    >
      <HistoryIcon aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
      History
    </button>
  );
}
