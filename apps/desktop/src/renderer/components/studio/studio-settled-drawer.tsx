import { ArrowLeftIcon, Loader2Icon } from "lucide-react";
import { useMemo, useState } from "react";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { SearchInput } from "../ui/search-input.tsx";

/**
 * The sidebar's Settled drawer: threads put away with Settle, searchable
 * by title, each with Reopen and Delete. Delete asks first, as from the
 * thread's own menu (`onDelete`).
 */
export function StudioSettledDrawer({
  onDelete,
}: {
  readonly onDelete: (chatId: string, title: string) => void;
}) {
  const settledChats = useStudioStore((s) => s.settledChats);
  const settledLoading = useStudioStore((s) => s.settledLoading);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const [query, setQuery] = useState("");

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const all = settledChats ?? [];
    return needle.length === 0
      ? all
      : all.filter((chat) => studioThreadTitle(chat).toLocaleLowerCase().includes(needle));
  }, [settledChats, query]);

  return (
    <section aria-label="Settled threads" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-col gap-2 px-1">
        <button
          type="button"
          onClick={actions.closeSettled}
          className="flex h-6 items-center gap-1 self-start rounded-sm px-1 text-[13px]/4 text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
          Active
        </button>
        <h3 className="px-1 font-display text-[14px]/5 font-semibold text-sidebar-foreground">
          Settled
        </h3>
        <SearchInput
          label="Search settled threads"
          value={query}
          onValueChange={setQuery}
          onClear={() => setQuery("")}
        />
      </div>
      {settledChats === null && settledLoading ? (
        <p className="flex items-center gap-2 px-2 py-2 text-[13px]/5 text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
          Loading…
        </p>
      ) : shown.length === 0 ? (
        <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">
          {query.trim().length > 0
            ? "No settled threads match."
            : "Threads you settle rest here, out of the way."}
        </p>
      ) : (
        <ul
          aria-label="Settled threads"
          className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable]"
        >
          {shown.map((chat) => {
            const title = studioThreadTitle(chat);
            return (
              <li key={chat.chatId} className="flex items-center gap-1 rounded-sm px-2 py-1">
                <span className="min-w-0 flex-1 truncate text-[13px]/5 text-sidebar-foreground">
                  {title}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="inline"
                  className="h-6 px-1.5 text-[12px]/4"
                  disabled={busyAction}
                  aria-label={`Reopen ${title}`}
                  onClick={() => {
                    void actions.reopenChat(chat.chatId);
                  }}
                >
                  Reopen
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="inline"
                  disabled={busyAction}
                  aria-label={`Delete ${title}`}
                  className="h-6 px-1.5 text-[12px]/4 text-muted-foreground hover:text-destructive"
                  onClick={() => onDelete(chat.chatId, title)}
                >
                  Delete
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
