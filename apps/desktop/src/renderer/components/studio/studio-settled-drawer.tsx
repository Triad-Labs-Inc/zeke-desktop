import type { StudioProject } from "@zeke/shared";
import { ArrowLeftIcon, Loader2Icon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { studioSettledIn, studioSettledPage } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { SearchInput } from "../ui/search-input.tsx";
import { StudioSidebarScroll, studioRowClass } from "./studio-sidebar-parts.tsx";

/**
 * The sidebar's Settled drawer: threads put away with Settle, searchable by
 * title and only `project`'s when the sidebar is narrowed to one, each with
 * Reopen and Delete. Delete asks first, as from the thread's own menu
 * (`onDelete`).
 */
export function StudioSettledDrawer({
  project,
  onDelete,
}: {
  readonly project: StudioProject | undefined;
  readonly onDelete: (chatId: string, title: string) => void;
}) {
  const settledChats = useStudioStore((s) => s.settledChats);
  const archivedChatCount = useStudioStore((s) => s.archivedChatCount);
  const settledLoading = useStudioStore((s) => s.settledLoading);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const projectId = project?.projectId ?? null;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(studioSettledPage);
  const [hasMore, setHasMore] = useState(false);
  const text = query.trim();

  // What the window knows shows at once; the store then answers for all it has, however old.
  const shown = useMemo(
    () => studioSettledIn(settledChats ?? [], { projectId, text }),
    [settledChats, projectId, text],
  );
  useEffect(() => {
    // Read again whenever the total changes, while there are any.
    if (archivedChatCount === 0) {
      return undefined;
    }
    let isCurrent = true;
    void actions.refreshSettled({ projectId, text, limit }).then((read) => {
      if (isCurrent && read !== null) {
        setHasMore(read.hasMore);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [actions, projectId, text, limit, archivedChatCount]);

  return (
    <section
      aria-label="Settled threads"
      className="mt-3 flex min-h-0 flex-1 flex-col gap-2 short:flex-none"
    >
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={actions.closeSettled}
          className="flex h-6 items-center gap-1 self-start rounded-sm px-2 text-detail text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
          Active
        </button>
        <h3 className="truncate px-2.5 text-sm font-semibold text-sidebar-foreground">
          {project === undefined ? "Settled" : `Settled in ${project.name}`}
        </h3>
        <SearchInput
          label="Search settled threads"
          value={query}
          onValueChange={setQuery}
          onClear={() => setQuery("")}
        />
      </div>
      {shown.length === 0 && settledLoading ? (
        <p className="flex items-center gap-2 px-2.5 py-2 text-detail text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
          Loading…
        </p>
      ) : shown.length === 0 ? (
        <p className="px-2.5 py-2 text-detail text-muted-foreground">
          {text.length > 0
            ? "No settled threads match."
            : "Threads you settle rest here, out of the way."}
        </p>
      ) : (
        <StudioSidebarScroll>
          <ul aria-label="Settled threads" className="flex flex-col gap-0.5">
            {shown.map((chat) => {
              const title = studioThreadTitle(chat);
              return (
                <li key={chat.chatId} className="flex h-9 shrink-0 items-center gap-1 pr-1 pl-2.5">
                  <span className="min-w-0 flex-1 truncate text-sm text-sidebar-foreground">
                    {title}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-1.5"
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
                    size="sm"
                    disabled={busyAction}
                    aria-label={`Delete ${title}`}
                    className="px-1.5 text-muted-foreground hover:text-destructive"
                    onClick={() => onDelete(chat.chatId, title)}
                  >
                    Delete
                  </Button>
                </li>
              );
            })}
          </ul>
          {hasMore ? (
            <button
              type="button"
              disabled={settledLoading}
              onClick={() => setLimit(limit + studioSettledPage)}
              className={cn(studioRowClass, "h-7 px-2.5 text-xs text-muted-foreground")}
            >
              Show more
            </button>
          ) : null}
        </StudioSidebarScroll>
      )}
    </section>
  );
}
