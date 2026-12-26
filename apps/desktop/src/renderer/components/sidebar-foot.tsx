import type { LiveViewEncoded } from "@zeke/shared";
import { filesNotAddedElsewhere } from "../lib/addedFiles.ts";
import { placeOfSpacesPage } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { studioStore } from "../lib/studioStore.ts";
import { liveOf } from "../lib/useLive.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WindowDrafts } from "../lib/windowDrafts.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { FilesNotAdded } from "./added-files.tsx";
import { Notice } from "./notice.tsx";
import { StudioMachineWarning } from "./studio/studio-machine-warning.tsx";
import { UpdateReady } from "./update-ready.tsx";
import { UpdatedNotice } from "./updated-notice.tsx";

/**
 * The foot of the sidebar column, under whichever sidebar is above it
 * (Home's, the DMs list or Settings'): a quiet "Reconnecting…" while the
 * workspace on screen has been without its live connection for more than
 * a moment, then "Update ready", or "Updated to" after a restart into a
 * new version. It is mounted once, by the app shell, so none of these
 * ever shows twice; with nothing to say it takes no room (`empty:hidden`).
 */
export function SidebarFoot({
  entry,
  live,
  updates,
  releaseNotes,
  drafts,
  onSeeWhatsNew,
  focusWhenGone,
  className,
}: {
  /** The workspace on screen, whose connection "Reconnecting…" is about. */
  entry: AccountWorkspace | undefined;
  live: LiveViewEncoded | undefined;
  updates: UpdatesController;
  releaseNotes: ReleaseNotesController;
  drafts: WindowDrafts;
  onSeeWhatsNew: () => void;
  /** What takes the focus when a card that had it goes (`UpdatedNotice`'s Dismiss). */
  focusWhenGone: () => HTMLElement | null;
  className?: string;
}) {
  const reconnecting = entry !== undefined && liveOf(live, entry)?.connection === "reconnecting";
  return (
    <div
      className={cn(
        "flex shrink-0 flex-col gap-2 border-t border-sidebar-border pt-3 empty:hidden",
        className,
      )}
    >
      {reconnecting ? <ReconnectingLine /> : null}
      <UpdateReady updates={updates} drafts={drafts} />
      <UpdatedNotice
        releaseNotes={releaseNotes}
        updates={updates}
        onSeeWhatsNew={onSeeWhatsNew}
        focusWhenGone={focusWhenGone}
      />
    </div>
  );
}

/**
 * What only the sidebar says, above the page while the sidebar is hidden: the
 * foot's lines, what failed in Spaces, and Studio's warning about this
 * computer. "Update ready" is in the account menu as well, with its dot.
 */
export function HiddenSidebarNotices({
  entry,
  live,
  updates,
  pages,
  docs,
  docsNotice,
}: {
  entry: AccountWorkspace | undefined;
  live: LiveViewEncoded | undefined;
  updates: UpdatesController;
  pages: WorkspacePageController;
  docs: DocsController;
  docsNotice: string | null;
}) {
  const shownHome =
    pages.page === "docs" && docs.openDocId === null && docs.spacesPage !== null
      ? placeOfSpacesPage(docs.spacesPage)
      : null;
  const reconnecting = entry !== undefined && liveOf(live, entry)?.connection === "reconnecting";
  return (
    <>
      {reconnecting ? <ReconnectingLine /> : null}
      {updates.notice === null ? null : (
        <p role="status" className="text-detail text-muted-foreground">
          {updates.notice}
        </p>
      )}
      {pages.place === "docs" ? (
        <>
          <Notice text={docsNotice} />
          <FilesNotAdded
            files={filesNotAddedElsewhere(docs.added.files, shownHome)}
            added={docs.added}
          />
        </>
      ) : null}
      {pages.place === "studio" ? (
        <StudioMachineWarning
          onOpenThread={(chatId) => {
            pages.closeSearch();
            void studioStore.getState().actions.selectChat(chatId);
          }}
        />
      ) : null}
    </>
  );
}

/** "Reconnecting…" with the grey dot of something unusual; a status, never an alert. */
function ReconnectingLine() {
  return (
    <p
      role="status"
      className="flex items-center gap-2 px-2 text-detail font-medium text-sidebar-foreground"
    >
      <span aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-working" />
      Reconnecting…
    </p>
  );
}
