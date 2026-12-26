import { ArrowUpIcon, FileUpIcon, PenLineIcon, PlusIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { creatableDocKinds } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  keepAgentLineDraft,
  sendAgentLineDraft,
  useAgentLineDraft,
} from "../lib/agentLineDrafts.ts";
import { spacesInOrder } from "../lib/arrangedPlaces.ts";
import { docTitleOf, isPersonalDoc, personalAccessLine } from "../lib/docsSidebar.ts";
import { type DocTemplate, docTemplates } from "../lib/docTemplates.ts";
import { readQuickSwitcherRecents } from "../lib/quickSwitcherRecents.ts";
import {
  docKindOf,
  docPlaceName,
  docsLine,
  docsListViewOf,
  docsSums,
  editedLine,
  kindLabel,
  peopleLine,
  personalSum,
  spacesListViewOf,
} from "../lib/spaces.ts";
import { startStudioThread } from "../lib/studioThreadStart.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useNow } from "../lib/useNow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { BringFiles, ChooseFiles } from "./added-files.tsx";
import { KindIcon } from "./doc-kind-mark.tsx";
import { TemplateIcon } from "./doc-template-picker.tsx";
import { recentDocsOf } from "./docs-sidebar-top-rows.tsx";
import { DocsNoticeWhileFolded, DocsSidebarToggleBar } from "./docs-sidebar-toggle.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SpaceTile } from "./space-tile.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** How many documents "Pick up where you left off" lists. */
const recentsShown = 4;

/** How many cards show before the rest are asked for, so what is under them stays near. */
const cardsShown = 12;

const noDocs: ReadonlyArray<DocEncoded> = [];

/** What the first Space may be for, and the name New Space then suggests. */
const firstSpaces = [
  { label: "A team", name: "Team" },
  { label: "A project", name: "Project" },
  { label: "A client", name: "Client" },
] as const;

/**
 * Spaces with nothing open: the person's Spaces as cards, Personal first,
 * then making something new (in Personal) and what was opened last on this
 * computer. Someone with only Personal is offered their first Space;
 * someone with no documents at all is welcomed. The cards say only what the
 * lists the app holds say: a count not known yet is left out.
 */
export function SpacesPage({
  entry,
  docs,
  viewerName,
  onOpenStudio,
  notices,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  viewerName: string;
  /** Goes to Studio; `null` where there is none, and then no agent line. */
  onOpenStudio: (() => void) | null;
  notices: ReactNode;
}) {
  const listed = docs.workspace?.docs ?? noDocs;
  const spaceList = docs.spaces.workspace;
  // A cached or failed list may miss something: only a known one says there is none.
  const { known: docsKnown, failed: docsFailed } = docsListViewOf(docs.workspace);
  const { known: spacesKnown, loading: spacesLoading } = spacesListViewOf(spaceList);
  const spaces = spacesInOrder(docs.lists.spaces);
  const { sums, personalPeople } = useMemo(
    () => ({
      sums: docsSums(listed),
      personalPeople: personalAccessLine(listed.filter(isPersonalDoc)),
    }),
    [listed],
  );
  const firstTime = listed.length === 0 && docsKnown;
  // The two lists load apart: the docs may show a Space before its own list does.
  const docsShowSpace = [...sums.keys()].some((place) => place !== personalSum);
  const onlyPersonal = spaces.length === 0 && spacesKnown && !docsShowSpace;
  const problems = new Set([
    ...(docsFailed ? [docs.workspace?.error ?? "Zeke could not load your docs."] : []),
    ...(spaceList === undefined || (spaceList.status !== "error" && spaceList.error === null)
      ? []
      : [spaceList.error ?? "Zeke could not load your Spaces."]),
  ]);
  // Read as the page shows: opening a document leaves it.
  const [recentIds] = useState(
    () => readQuickSwitcherRecents(entry.accountId, entry.workspace.id).docIds,
  );
  const recents = recentDocsOf(listed, recentIds).slice(0, recentsShown);
  const now = new Date(useNow(60_000));
  const newSpace = (suggestedName?: string) => docs.setCreateSpaceOpen(true, suggestedName);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  // To where they show up, as a drop on this page does.
  const chooseFiles = async () => {
    if (await docs.added.choose({ kind: "personal", folderId: null })) {
      docs.showSpaces({ kind: "personal" });
    }
  };
  const handleImport = async () => {
    setImportNotice(null);
    const error = await docs.importFiles({ folderId: null }, { showsOwnError: true });
    if (error !== null) {
      setImportNotice(error);
    }
  };
  const handleTemplate = async (template: DocTemplate) => {
    setImportNotice(null);
    const error = await docs.createDocFromTemplate(
      template.id,
      { folderId: null },
      { showsOwnError: true },
    );
    if (error !== null) {
      setImportNotice(error);
    }
  };
  const personal = (
    <SpaceCard
      mark={<InitialAvatar userId={entry.accountId} name={viewerName} size="sm" />}
      name="Personal"
      people={docsKnown || sums.has(personalSum) ? personalPeople : null}
      contents={docsLine(sums.get(personalSum), {
        known: docsKnown,
        viewerId: entry.accountId,
        now,
      })}
      onOpen={() => docs.showSpaces({ kind: "personal" })}
    />
  );
  return (
    <main
      aria-label="Spaces"
      className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <DocsSidebarToggleBar />
      <div className="flex justify-center px-6 pt-7 pb-10 sm:px-10">
        <div className="@container flex w-full max-w-[960px] flex-col">
          {notices}
          <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pt-5 pb-[22px]">
            <div className="flex flex-col gap-1.5">
              <h1
                tabIndex={-1}
                className="font-display text-display font-bold tracking-[-0.02em] text-foreground outline-hidden"
              >
                {firstTime ? "Welcome to Spaces" : "Spaces"}
              </h1>
              <p className="text-message text-muted-foreground">
                {firstTime
                  ? "Docs, slides, sheets and whiteboards live here. They're private until you share them."
                  : onlyPersonal
                    ? "Personal is yours alone. Every other Space can have people in it."
                    : "A Space holds the docs of one team, project or client."}
              </p>
            </div>
            {onlyPersonal ? null : <NewSpaceButton onClick={() => newSpace()} />}
          </header>
          {onlyPersonal ? (
            <div className="grid gap-3 @[720px]:grid-cols-3">
              {personal}
              <FirstSpace onNewSpace={newSpace} />
            </div>
          ) : (
            <SpaceCards
              cards={[
                <li key="personal" className="flex min-w-0">
                  {personal}
                </li>,
                ...spaces.map((space) => (
                  <li key={space.id} className="flex min-w-0">
                    <SpaceCard
                      mark={<SpaceTile name={space.name} size="card" />}
                      name={space.name}
                      people={peopleLine(space)}
                      contents={docsLine(sums.get(space.id), {
                        known: docsKnown,
                        viewerId: entry.accountId,
                        now,
                        alone: space.memberCount <= 1,
                      })}
                      onOpen={() => docs.showSpaces({ kind: "space", spaceId: space.id })}
                    />
                  </li>
                )),
              ]}
            />
          )}
          {spacesLoading ? (
            <p role="status" className="pt-3 text-sm text-muted-foreground">
              Loading Spaces…
            </p>
          ) : null}
          {problems.size === 0 ? null : (
            <div className="flex flex-wrap items-center gap-x-2 pt-3 text-sm">
              <p className="text-muted-foreground">{[...problems].join(" ")}</p>
              <Button
                variant="link"
                size="inline"
                onClick={() => {
                  docs.reload();
                  docs.spaces.reload();
                }}
              >
                Try again
              </Button>
            </div>
          )}
          <section aria-labelledby="spaces-make" className="flex flex-col gap-2.5 pt-[34px]">
            <h2 id="spaces-make" className="text-heading font-semibold text-foreground">
              Make something new
            </h2>
            {onOpenStudio === null ? null : <AgentLine entry={entry} onOpenStudio={onOpenStudio} />}
            <div className="flex flex-wrap items-center gap-2">
              {creatableDocKinds.map((kind) => (
                <Button
                  key={kind}
                  variant="outline"
                  disabled={docs.creating}
                  onClick={() => void docs.createDoc(null, kind)}
                >
                  <KindIcon kind={kind} strokeWidth={1.9} className="size-[15px]" />
                  {kindLabel(kind)}
                </Button>
              ))}
              {firstTime ? null : (
                <p className="pl-2 text-detail text-muted-foreground">
                  or drop a file here, or{" "}
                  <ChooseFiles onChoose={() => void chooseFiles()}>choose one</ChooseFiles>
                </p>
              )}
            </div>
            <DocsNoticeWhileFolded notice={docs.notice} />
            {importNotice === null ? null : (
              <div className="flex items-center gap-3 text-detail">
                <Notice text={importNotice} />
                <Button variant="ghost" size="sm" onClick={() => setImportNotice(null)}>
                  Dismiss
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <Button
                variant="outline"
                size="sm"
                disabled={docs.creating}
                onClick={() => void handleImport()}
              >
                <FileUpIcon aria-hidden="true" className="text-muted-foreground" />
                Import file…
              </Button>
              <span className="text-detail text-muted-foreground">.md, .html, .txt</span>
            </div>
            {firstTime ? <BringFiles onChoose={() => void chooseFiles()} /> : null}
          </section>
          <section aria-label="Start from a template" className="flex flex-col gap-3 pt-[34px]">
            <h2 className="text-detail font-semibold text-muted-foreground">
              Start from a template
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {docTemplates.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  disabled={docs.creating}
                  onClick={() => void handleTemplate(template)}
                  className="group flex flex-col items-start gap-1 rounded-xl border border-border bg-background p-4 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
                >
                  <TemplateIcon
                    id={template.id}
                    className="mb-1.5 text-muted-foreground transition-colors group-hover:text-foreground"
                  />
                  <span className="text-message font-semibold text-foreground">
                    {template.title}
                  </span>
                  <span className="w-full truncate text-detail text-muted-foreground">
                    {template.description}
                  </span>
                </button>
              ))}
            </div>
          </section>
          {recents.length === 0 ? null : (
            <RecentDocs recents={recents} docs={docs} viewerId={entry.accountId} now={now} />
          )}
        </div>
      </div>
    </main>
  );
}

function NewSpaceButton({ onClick }: { onClick: () => void }) {
  return (
    <Button onClick={onClick}>
      <PlusIcon aria-hidden="true" strokeWidth={2.4} className="size-3.5" />
      New Space
    </Button>
  );
}

/** The cards in rows; past {@link cardsShown} the rest are behind a button. */
function SpaceCards({ cards }: { cards: ReadonlyArray<ReactNode> }) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  // On from where the keyboard was: the first card that appeared.
  useEffect(() => {
    if (all) list.current?.children.item(cardsShown)?.querySelector("button")?.focus();
  }, [all]);
  const more = cards.length - cardsShown;
  return (
    <>
      <ul
        ref={list}
        aria-label="Your Spaces"
        className="grid gap-3 @[520px]:grid-cols-2 @[800px]:grid-cols-3"
      >
        {all ? cards : cards.slice(0, cardsShown)}
      </ul>
      {more <= 0 ? null : (
        <Button
          variant="ghost"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="mt-2 -ml-3 self-start text-muted-foreground"
        >
          {all ? "Show fewer" : `Show ${more} more`}
        </Button>
      )}
    </>
  );
}

/** One place: its name, who can open it, and what is in it. The whole card opens it. */
function SpaceCard({
  mark,
  name,
  people,
  contents,
  onOpen,
}: {
  mark: ReactNode;
  name: string;
  people: string | null;
  contents: string | null;
  onOpen: () => void;
}) {
  return (
    <div className="relative flex min-h-28 w-full min-w-0 flex-col justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3.5 hover:bg-accent">
      <div className="flex min-w-0 items-center gap-2.5">
        {mark}
        {/* The one click target, stretched over the card with its focus outline. */}
        <button
          type="button"
          title={name}
          onClick={onOpen}
          className="min-w-0 flex-1 truncate text-left text-heading font-semibold text-foreground outline-hidden after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-ring"
        >
          {name}
        </button>
      </div>
      <div className="flex flex-col gap-0.5 text-detail text-muted-foreground">
        {people === null ? null : <p className="truncate">{people}</p>}
        {contents === null ? null : <p className="truncate">{contents}</p>}
      </div>
    </div>
  );
}

/** Beside Personal while it is the only one: what a Space is for, and making the first. */
function FirstSpace({ onNewSpace }: { onNewSpace: (suggestedName?: string) => void }) {
  return (
    <section
      aria-labelledby="spaces-first"
      className="flex flex-col gap-4 rounded-lg bg-sidebar px-6 py-[22px] @[720px]:col-span-2"
    >
      <div className="flex flex-col gap-1">
        <h2
          id="spaces-first"
          className="font-display text-xl font-bold tracking-[-0.01em] text-foreground"
        >
          Make a Space for work you share
        </h2>
        <p className="text-sm text-muted-foreground">
          Everyone you add sees everything in it. You choose who can edit, comment or view.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NewSpaceButton onClick={() => onNewSpace()} />
        <span id="spaces-first-with" className="px-1 text-detail text-muted-foreground">
          or start with
        </span>
        <div role="group" aria-labelledby="spaces-first-with" className="flex flex-wrap gap-2">
          {firstSpaces.map(({ label, name }) => (
            <Button key={label} variant="outline" onClick={() => onNewSpace(name)}>
              {label}
            </Button>
          ))}
        </div>
      </div>
    </section>
  );
}

/** One line that says what to make: Enter starts a Studio thread with it ({@link startStudioThread}). */
function AgentLine({ entry, onOpenStudio }: { entry: AccountWorkspace; onOpenStudio: () => void }) {
  const text = useAgentLineDraft(entry);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void sendAgentLineDraft(entry, (words) => {
      onOpenStudio();
      return startStudioThread(words);
    });
  };
  return (
    <form
      onSubmit={submit}
      // `ph-no-capture`: these words are Studio's, which never reach session replay.
      className="ph-no-capture flex h-12 shrink-0 items-center gap-2.5 rounded-lg border border-input bg-background pr-2 pl-4 shadow-xs has-[input:focus]:border-ring has-[input:focus]:ring-[3px] has-[input:focus]:ring-ring/50"
    >
      <PenLineIcon
        aria-hidden="true"
        strokeWidth={1.8}
        className="size-[17px] shrink-0 text-muted-foreground"
      />
      <Input
        aria-label="Describe it, and an agent makes the first draft"
        placeholder="Describe it, and an agent makes the first draft"
        value={text}
        onValueChange={(next) => keepAgentLineDraft(entry, next)}
        className="h-full flex-1 border-0 px-0 text-message focus-visible:ring-0 dark:bg-transparent"
      />
      <Button
        type="submit"
        size="icon-sm"
        aria-label="Start in Studio"
        disabled={text.trim() === ""}
        className="size-7.5 rounded-md"
      >
        <ArrowUpIcon aria-hidden="true" strokeWidth={2.4} className="size-3.5" />
      </Button>
    </form>
  );
}

/** The documents opened last on this computer: where each lives, and who edited it when. */
function RecentDocs({
  recents,
  docs,
  viewerId,
  now,
}: {
  recents: ReadonlyArray<DocEncoded>;
  docs: DocsController;
  viewerId: string;
  now: Date;
}) {
  const spaces = docs.spaces.workspace?.spaces ?? [];
  return (
    <section aria-labelledby="spaces-recents" className="flex flex-col gap-2.5 pt-[34px]">
      <h2 id="spaces-recents" className="text-heading font-semibold text-foreground">
        Pick up where you left off
      </h2>
      <ul className="flex flex-col">
        {recents.map((doc) => {
          const kind = docKindOf(doc);
          return (
            <li key={doc.id} className="h-11 border-t border-border">
              <button
                type="button"
                onClick={() => docs.open(doc.id)}
                className="flex size-full items-center gap-2.5 text-left text-detail text-muted-foreground hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <KindIcon kind={kind} strokeWidth={1.9} className="size-4" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {docTitleOf(doc.title)}
                </span>
                <span className="hidden w-[190px] shrink-0 truncate pr-3 @xl:block">
                  {docPlaceName(doc, spaces)}
                </span>
                <span className="w-[170px] shrink-0 truncate">
                  {editedLine(doc, viewerId, now)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
