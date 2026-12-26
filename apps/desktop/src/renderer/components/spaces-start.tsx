import { ArrowUpIcon, FileUpIcon, SparklesIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { creatableDocKinds } from "../../desktopDocKinds.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  keepAgentLineDraft,
  sendAgentLineDraft,
  useAgentLineDraft,
} from "../lib/agentLineDrafts.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { type DocTemplate, docTemplates } from "../lib/docTemplates.ts";
import { readQuickSwitcherRecents } from "../lib/quickSwitcherRecents.ts";
import { docKindOf, docPlaceName, docsListViewOf, editedLine, kindLabel } from "../lib/spaces.ts";
import { startStudioThread } from "../lib/studioThreadStart.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useNow } from "../lib/useNow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { BringFiles, ChooseFiles } from "./added-files.tsx";
import { KindIcon, KindTile } from "./doc-kind-mark.tsx";
import { TemplateIcon } from "./doc-template-picker.tsx";
import { recentDocsOf } from "./docs-sidebar-top-rows.tsx";
import { DocsNoticeWhileFolded, DocsSidebarToggleBar } from "./docs-sidebar-toggle.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** How many documents "Pick up where you left off" lists (board 9). */
const recentsShown = 4;

/**
 * Spaces with nothing open (board 9): a line that starts an agent in
 * Studio, the four kinds of document, each made in Personal, and those
 * opened last on this computer, and files of the computer brought in.
 * Someone with no documents at all is welcomed instead (board 10).
 */
export function SpacesStart({
  entry,
  docs,
  onOpenStudio,
  notices,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  /** Goes to Studio; `null` where there is none, and then no agent line. */
  onOpenStudio: (() => void) | null;
  notices: ReactNode;
}) {
  const listed = docs.workspace?.docs ?? [];
  // A cached or failed list may miss documents: only a known one says there are none.
  const firstTime = listed.length === 0 && docsListViewOf(docs.workspace).known;
  // Read as the page shows: opening a document leaves it.
  const [recentIds] = useState(
    () => readQuickSwitcherRecents(entry.accountId, entry.workspace.id).docIds,
  );
  const recents = recentDocsOf(listed, recentIds).slice(0, recentsShown);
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
  return (
    <main
      aria-label="Start in Spaces"
      className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <DocsSidebarToggleBar />
      <div className="flex justify-center px-6 pt-7 pb-10 sm:px-10">
        <div className="@container flex w-full max-w-[760px] flex-col gap-7">
          {notices}
          <header className="flex flex-col gap-1.5 pt-11">
            <h1
              tabIndex={-1}
              className="font-display text-display font-bold tracking-[-0.02em] text-foreground outline-hidden"
            >
              {firstTime ? "Welcome to Spaces" : "What are you working on?"}
            </h1>
            <p className="text-message text-muted-foreground">
              {firstTime
                ? "Docs, slides, sheets and whiteboards live here. They're private until you share them."
                : "New things start in Personal. Move them to a Space when you want company."}
            </p>
          </header>
          {onOpenStudio === null ? null : <AgentLine entry={entry} onOpenStudio={onOpenStudio} />}
          <div className="flex flex-col gap-2.5">
            <div className="grid grid-cols-2 gap-2.5 @xl:grid-cols-4">
              {creatableDocKinds.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  disabled={docs.creating}
                  onClick={() => void docs.createDoc(null, kind)}
                  className="flex items-center gap-2.5 rounded-lg border border-border px-3 py-[11px] text-left text-sm font-semibold text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
                >
                  <KindTile kind={kind} size="start" />
                  {kindLabel(kind)}
                </button>
              ))}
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
          </div>
          <section aria-label="Start from a template" className="flex flex-col gap-3">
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
          {firstTime ? (
            <BringFiles onChoose={() => void chooseFiles()} />
          ) : (
            <>
              {recents.length === 0 ? null : (
                <RecentDocs recents={recents} docs={docs} viewerId={entry.accountId} />
              )}
              <p className="text-detail text-muted-foreground">
                Have a file already? Drop it anywhere on this page, or{" "}
                <ChooseFiles onChoose={() => void chooseFiles()}>choose one</ChooseFiles>.
              </p>
            </>
          )}
        </div>
      </div>
    </main>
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
      className="ph-no-capture flex h-12 shrink-0 items-center gap-2.5 rounded-lg border border-input bg-background pr-2 pl-4 shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50"
    >
      <SparklesIcon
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
}: {
  recents: ReadonlyArray<DocEncoded>;
  docs: DocsController;
  viewerId: string;
}) {
  const now = new Date(useNow(60_000));
  const spaces = docs.spaces.workspace?.spaces ?? [];
  return (
    <section aria-labelledby="spaces-start-recents" className="flex flex-col gap-2 pt-2">
      <h2 id="spaces-start-recents" className="text-detail font-semibold text-muted-foreground">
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
                <span className="hidden w-[180px] shrink-0 truncate pr-3 @xl:block">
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
