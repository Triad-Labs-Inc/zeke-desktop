import { UsersIcon } from "lucide-react";
import type { ReactNode } from "react";
import { sharedFromWords, type SharedWithMeTab, sharedWithMeOf } from "../lib/docsSidebar.ts";
import { itemsOfDocs } from "../lib/arrangedPlaces.ts";
import { docsListViewOf, homeRows } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import {
  type HomeColumn,
  HomeFrame,
  HomeHeader,
  HomeLoadError,
  HomeRows,
  HomeTile,
  HomeToolbar,
  PersonCell,
  useHomeFilters,
} from "./documents-home.tsx";

const tabs: ReadonlyArray<{ readonly tab: SharedWithMeTab; readonly label: string }> = [
  { tab: "all", label: "All" },
  { tab: "people", label: "People" },
  { tab: "channels", label: "Channels" },
];

const fromColumn: HomeColumn = {
  heading: "From",
  cell: (doc) => (
    <PersonCell userId={doc.ownerId} name={doc.ownerName}>
      {sharedFromWords(doc)}
    </PersonCell>
  ),
  words: sharedFromWords,
};

/**
 * Shared with me (board 16): the docs other people shared with the person,
 * or with a channel they are in, newest edit first, each saying who it
 * came from and through which channel. They live in their owner's
 * Personal, so nothing is made here.
 */
export function SharedWithMe({ docs, notices }: { docs: DocsController; notices: ReactNode }) {
  const listed = docs.workspace?.docs ?? [];
  const filters = useHomeFilters<SharedWithMeTab>("all", tabs);
  const { failed, known } = docsListViewOf(docs.workspace);
  const counted = tabs.map((each) => ({ ...each, count: sharedWithMeOf(listed, each.tab).length }));
  const none = sharedWithMeOf(listed, "all").length === 0;
  return (
    <HomeFrame name="Shared with me" docs={docs}>
      {notices}
      <HomeHeader
        mark={
          <HomeTile>
            <UsersIcon aria-hidden="true" className="size-[26px]" strokeWidth={1.7} />
          </HomeTile>
        }
        name="Shared with me"
        description="Docs people shared with you, or with a channel you're in."
        access={null}
      />
      <HomeLoadError
        error={failed ? (docs.workspace?.error ?? "Zeke could not load your docs.") : null}
        onTryAgain={docs.reload}
      />
      {none ? (
        failed ? null : known ? (
          <p className="border-t border-border py-6 text-sm text-muted-foreground">
            Nothing shared with you yet.
          </p>
        ) : (
          <p role="status" className="border-t border-border py-6 text-sm text-muted-foreground">
            Loading docs…
          </p>
        )
      ) : (
        <>
          <HomeToolbar
            tabs={counted}
            tabsLabel="Shared by"
            filters={filters}
            editedLabel="Newest first"
            searchLabel="Search Shared with me"
          />
          <HomeRows
            items={itemsOfDocs(homeRows(sharedWithMeOf(listed, filters.tab), filters))}
            column={fromColumn}
            unsentDocIds={docs.workspace?.unsentDocIds ?? []}
            hereNowOf={docs.spaces.hereNowOf}
            onOpen={docs.open}
            query={filters.query}
          />
        </>
      )}
    </HomeFrame>
  );
}
