import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { openStudioThread } from "../../lib/studioThreadOpen.ts";
import { studioThreadForestOf } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

const useListedTitle = (chatId: string | null): string | null =>
  useStudioStore((s) => {
    const node = chatId === null ? undefined : studioThreadForestOf(s).byId.get(chatId);
    return node === undefined ? null : studioThreadTitle(node.summary.chat);
  });

/** Another thread's title now, or `label`, the one it had then, once it is not in the list. */
export const useStudioThreadName = (chatId: string | null, label: string): string => {
  const title = useListedTitle(chatId);
  return title ?? (label.trim() === "" ? "another thread" : label);
};

/** Another thread's title, which opens it while it is in the list. */
export function StudioOtherThread({
  chatId,
  label,
  className = "font-medium text-foreground",
}: {
  readonly chatId: string | null;
  readonly label: string;
  readonly className?: string;
}) {
  const name = useStudioThreadName(chatId, label);
  const isListed = useListedTitle(chatId) !== null;
  return chatId === null || !isListed ? (
    <span title={name} className={cn("min-w-0 truncate", className)}>
      {name}
    </span>
  ) : (
    <Button
      type="button"
      variant="inline"
      size="inline"
      title={`Open ${name}`}
      onClick={() => openStudioThread(chatId)}
      className={cn("min-w-0 shrink truncate underline-offset-4 hover:underline", className)}
    >
      {name}
    </Button>
  );
}
