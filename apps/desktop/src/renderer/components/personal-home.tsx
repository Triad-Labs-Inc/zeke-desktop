import { FolderPlusIcon, GlobeIcon, HashIcon, LockIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import type { DocShareSources } from "../lib/docShare.ts";
import {
  isPersonalDoc,
  personalAccessLine,
  type SharedWith,
  sharedWithOf,
  sharedWithWords,
} from "../lib/docsSidebar.ts";
import {
  docKindOf,
  docsListViewOf,
  docsOfPersonalTab,
  homeRows,
  type PersonalTab,
  personalTabs,
} from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DocDialogs } from "./doc-dialogs.tsx";
import { SharedWithButton } from "./doc-share-menu.tsx";
import {
  type HomeColumn,
  HomeFrame,
  HomeHeader,
  HomeLoadError,
  HomeRows,
  HomeToolbar,
  NewMenu,
  NewMenuAction,
  PersonCell,
  useHomeFilters,
} from "./documents-home.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Personal's home (boards 14 and 18): the person's own docs outside any
 * Space, in a flat list as in a Space's home. Its third column says whom
 * each doc is shared with, by itself, and opens that doc's Share menu;
 * "Shared by you" keeps only those. Decks, sheets and whiteboards are
 * shared only through a Space, so theirs is no button.
 *
 * Nobody can be added to Personal and it cannot be renamed or deleted, so
 * its page bar has no Members and no ⋯.
 */
export function PersonalHome({
  entry,
  docs,
  viewerName,
  shareSources,
  notices,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  /** The person's name, for their face. */
  viewerName: string;
  /** The people and channels the Share menus offer. */
  shareSources: DocShareSources;
  notices: ReactNode;
}) {
  const personalDocs = (docs.workspace?.docs ?? []).filter(isPersonalDoc);
  const filters = useHomeFilters<PersonalTab>("all");
  const { loading, failed } = docsListViewOf(docs.workspace);
  const [namingFolder, setNamingFolder] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const createDoc = async () => {
    setNotice(null);
    setNotice(await docs.createDoc(null, { showsOwnError: true }));
  };
  return (
    <HomeFrame name="Personal" docs={docs}>
      {notices}
      <HomeHeader
        mark={<InitialAvatar userId={entry.accountId} name={viewerName} size="home" />}
        name="Personal"
        description="Your own Space. Drafts, notes and anything you're not ready to share."
        access={
          <>
            <LockIcon aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
            <span>{personalAccessLine(personalDocs)}</span>
          </>
        }
      />
      {notice === null ? null : (
        <p role="alert" className="pb-3 text-detail text-destructive">
          {notice}
        </p>
      )}
      <HomeLoadError
        error={failed ? (docs.workspace?.error ?? "Zeke could not load your docs.") : null}
        onTryAgain={docs.reload}
      />
      {personalDocs.length > 0 ? (
        <>
          <HomeToolbar
            tabs={personalTabs(personalDocs)}
            tabsLabel="Kinds"
            filters={filters}
            searchLabel="Search Personal"
            action={
              <NewMenu kinds={["doc"]} creating={docs.creating} onNew={() => void createDoc()}>
                <NewMenuAction
                  icon={FolderPlusIcon}
                  label="New folder"
                  onSelect={() => setNamingFolder(true)}
                />
              </NewMenu>
            }
          />
          <HomeRows
            rows={homeRows(docsOfPersonalTab(personalDocs, filters.tab), filters)}
            column={sharedWithColumn(entry, shareSources)}
            hereNowOf={docs.spaces.hereNowOf}
            onOpen={docs.open}
            query={filters.query}
          />
        </>
      ) : loading ? (
        <p role="status" className="border-t border-border py-6 text-sm text-muted-foreground">
          Loading your docs…
        </p>
      ) : failed ? null : (
        <div className="flex flex-col items-start gap-4 border-t border-border pt-8">
          <h2 className="text-message font-medium text-foreground">
            Nothing here yet. Only you can open what you write here, until you share it.
          </h2>
          <Button disabled={docs.creating} onClick={() => void createDoc()}>
            New doc
          </Button>
        </div>
      )}
      <DocDialogs
        request={namingFolder ? { kind: "new-folder" } : null}
        docs={docs}
        onClose={() => setNamingFolder(false)}
      />
    </HomeFrame>
  );
}

const sharedWithColumn = (entry: AccountWorkspace, shareSources: DocShareSources): HomeColumn => ({
  heading: "Shared with",
  // A prose doc's cell is its control's, over an empty one here.
  cell: (doc) => (docKindOf(doc) === "doc" ? null : <SharedWithCell doc={doc} />),
  words: (doc) => {
    const { names, more } = sharedWithWords(doc);
    return more === 0 ? names : `${names} +${more}`;
  },
  control: (doc) =>
    docKindOf(doc) === "doc" ? (
      <SharedWithButton entry={entry} doc={doc} sources={shareSources}>
        <SharedWithCell doc={doc} />
      </SharedWithButton>
    ) : null,
});

/** Whom a Personal doc is shared with: the first one's face, two names and "+N"; "Only you", quiet. */
function SharedWithCell({ doc }: { doc: DocEncoded }) {
  const [first] = sharedWithOf(doc);
  const { names, more } = sharedWithWords(doc);
  if (first === undefined) {
    return <span className="truncate text-sm text-muted-foreground">{names}</span>;
  }
  const extra =
    more === 0 ? null : <span className="shrink-0 text-sm text-muted-foreground">+{more}</span>;
  if (first.kind === "person") {
    return (
      <>
        <PersonCell userId={first.userId} name={first.name}>
          {names}
        </PersonCell>
        {extra}
      </>
    );
  }
  return (
    <>
      <SharedWithIcon kind={first.kind} />
      <span className="truncate text-sm text-foreground">{names}</span>
      {extra}
    </>
  );
}

function SharedWithIcon({ kind }: { kind: Exclude<SharedWith["kind"], "person"> }) {
  const Icon = kind === "channel" ? HashIcon : GlobeIcon;
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-foreground"
    >
      <Icon strokeWidth={2.4} className="size-3" />
    </span>
  );
}
