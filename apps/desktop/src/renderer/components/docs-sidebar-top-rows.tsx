import { ClockIcon, SearchIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { readQuickSwitcherRecents } from "../lib/quickSwitcherRecents.ts";
import { requestQuickSwitcher } from "../lib/quickSwitcherRequests.ts";
import { docKindOf } from "../lib/spaces.ts";
import { cn } from "../lib/utils.ts";
import { KindIcon } from "./doc-kind-mark.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The rows at the top of the Spaces sidebar (boards A1 to A3, 14): "Search
 * docs" opens ⌘T, which finds docs, decks and sheets by name with their
 * kind tiles; "Recents" lists the documents opened lately on this computer
 * (`quickSwitcherRecents.ts`), each with its kind's icon, and opens one;
 * "Shared with me" opens its page (`shared-with-me.tsx`).
 */

const topRowClass = cn(
  "flex h-[30px] w-full min-w-0 items-center gap-2 rounded-sm px-2.5 text-left text-sm font-normal text-sidebar-foreground",
  "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  "aria-expanded:bg-accent aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium",
);

/** The documents in `recentIds` the list still holds, newest first. */
export function recentDocsOf(
  docs: ReadonlyArray<DocEncoded>,
  recentIds: ReadonlyArray<string>,
): ReadonlyArray<DocEncoded> {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  return recentIds.flatMap((docId) => {
    const doc = byId.get(docId);
    return doc === undefined ? [] : [doc];
  });
}

export function DocsSidebarTopRows({
  accountId,
  workspaceId,
  docs,
  onOpenDoc,
  sharedWithMeShown,
  onOpenSharedWithMe,
}: {
  accountId: string;
  workspaceId: string;
  docs: ReadonlyArray<DocEncoded>;
  onOpenDoc: (docId: string) => void;
  /** Whether Shared with me is the page on screen. */
  sharedWithMeShown: boolean;
  onOpenSharedWithMe: () => void;
}) {
  // Read each time the menu opens: opening a doc elsewhere changes them.
  const [recentIds, setRecentIds] = useState<ReadonlyArray<string>>([]);
  const recents = recentDocsOf(docs, recentIds);
  return (
    <div className="flex flex-col gap-px pb-3">
      <button type="button" className={topRowClass} onClick={requestQuickSwitcher}>
        <SearchIcon
          aria-hidden="true"
          strokeWidth={2}
          className="size-[15px] shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate">Search docs</span>
      </button>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) setRecentIds(readQuickSwitcherRecents(accountId, workspaceId).docIds);
        }}
      >
        <DropdownMenuTrigger render={<button type="button" className={topRowClass} />}>
          <ClockIcon
            aria-hidden="true"
            strokeWidth={2}
            className="size-[15px] shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 truncate">Recents</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Recents</DropdownMenuLabel>
            {recents.length === 0 ? (
              <DropdownMenuItem disabled>Documents you open show here.</DropdownMenuItem>
            ) : (
              recents.map((doc) => {
                const kind = docKindOf(doc);
                return (
                  <DropdownMenuItem
                    key={doc.id}
                    label={docTitleOf(doc.title)}
                    onSelect={() => onOpenDoc(doc.id)}
                    className="gap-2"
                  >
                    <KindIcon
                      kind={kind}
                      strokeWidth={1.9}
                      className={cn("size-[15px]", kind === "doc" && "stroke-current")}
                    />
                    <span className="min-w-0 flex-1 truncate">{docTitleOf(doc.title)}</span>
                  </DropdownMenuItem>
                );
              })
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        type="button"
        aria-current={sharedWithMeShown ? "page" : undefined}
        className={topRowClass}
        onClick={onOpenSharedWithMe}
      >
        <UsersIcon
          aria-hidden="true"
          strokeWidth={2}
          className="size-[15px] shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate">Shared with me</span>
      </button>
    </div>
  );
}
