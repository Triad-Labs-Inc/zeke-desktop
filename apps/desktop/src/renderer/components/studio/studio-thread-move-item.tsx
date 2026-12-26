import type { StudioChatSummary } from "../../../studioIpc.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { studioThreadMoveOf } from "../../lib/studioThreadMove.ts";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";

/** "Make it a separate thread" or "Move under …" in a thread's ⋯ menu, when it can go either way. */
export function StudioThreadMoveItem({
  summary,
  onMove,
}: {
  readonly summary: StudioChatSummary;
  /** Under that thread, or out of the one it is in. */
  readonly onMove: (to: string | null) => void;
}) {
  const busyAction = useStudioStore((s) => s.busyAction);
  // The menu is open for a moment only, so it may look through the list.
  const chats = useStudioStore((s) => s.chats);
  const move = studioThreadMoveOf(summary, chats);
  return move === null ? null : (
    <DropdownMenuItem
      label={move.label}
      disabled={busyAction}
      description={move.description}
      onSelect={() => onMove(move.to)}
    >
      <span className="truncate" title={move.label}>
        {move.label}
      </span>
    </DropdownMenuItem>
  );
}
