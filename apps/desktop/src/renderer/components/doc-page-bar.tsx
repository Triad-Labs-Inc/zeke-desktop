import {
  ChevronRightIcon,
  EyeIcon,
  LockIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";
import type { DocEncoded, DocSessionState } from "../../docsIpc.ts";
import { docTitleOf, isPrivateDoc, spaceIdOf } from "../lib/docsSidebar.ts";
import { docKindOf } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DocDialogRequest, DocDialogs } from "./doc-dialogs.tsx";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { DocPresence } from "./doc-presence.tsx";
import { SyncWord } from "./doc-save-word.tsx";
import { DocMenuItems, hasDocActions, RowMenu } from "./docs-sidebar-rows.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { audienceSummary, type DocShareSources } from "../lib/docShare.ts";
import { DocShareButton, docDetailsVersion, useDocDetails } from "./doc-share-menu.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.tsx";

/**
 * The bar over an open doc, 44 high, from the board "A4 · Opened by
 * someone who can only view": where the doc is (Private or Shared, then
 * its title), and at the right who else is here (`DocPresence`, the one
 * part that truncates), a quiet sync word only while it matters,
 * "You can view" (or "You can comment") for who may not edit, for who
 * may edit who has it (its owner) or whether its public link is on
 * (another editor) and Share (`doc-share-menu.tsx`), and the doc's ⋯
 * (Rename, Move to folder, Move to a Space, Make private, Delete, as the
 * person may, and Version history for who may edit it). A doc in a Space
 * names its Space, and its Share opens the Space's Members for everyone
 * in it (board A5): a Space gives one role for all of its documents. A
 * deck or a sheet outside a Space is its owner's alone, with no Share.
 *
 * Anyone who can open a Space's doc can take a private copy of it to
 * Studio (E30) from the ⋯; a viewer or commenter, who cannot share it,
 * gets "Take a private copy" where Share goes instead (D24).
 */
export function DocPageBar({
  entry,
  doc,
  docs,
  store,
  shareSources,
  onRename,
  onHistory,
  comments,
  readOnly,
  onPrivateCopy,
  onImportFiles = null,
}: {
  entry: AccountWorkspace;
  /** The doc as the list has it; `undefined` until the list does. */
  doc: DocEncoded | undefined;
  docs: DocsController;
  store: DocSessionStore;
  /** The people and channels the share menu offers. */
  shareSources: DocShareSources;
  /** Rename: puts the caret in the title. */
  onRename: () => void;
  /** Opens the doc's History beside it; `null` offers none (who may not edit). */
  onHistory: (() => void) | null;
  /** The Comments button, for someone who may comment; `null` shows none (a viewer). */
  comments: {
    readonly open: boolean;
    readonly count: number;
    readonly onToggle: () => void;
  } | null;
  /** The person may only read or comment: in a Space, Take a private copy goes where Share is. */
  readOnly: boolean;
  /** Asks to take a private copy into Studio; `null` while one cannot be taken. */
  onPrivateCopy: (() => void) | null;
  /** Imports `.md`, `.html`, or `.txt` files into this doc's location; `null` hides the action. */
  onImportFiles?: (() => void) | null;
}) {
  const [dialog, setDialog] = useState<DocDialogRequest | null>(null);
  const spaceId = doc === undefined ? null : spaceIdOf(doc);
  const space = docs.spaces.summaryOf(spaceId);
  const isPrivate = doc === undefined || isPrivateDoc(doc);
  const SectionIcon = space !== undefined ? SpaceIcon : isPrivate ? LockIcon : UsersIcon;
  const sectionName = space?.name ?? (isPrivate ? "Private" : "Shared");
  const role = entry.workspace.role;
  const capabilitiesOf = (state: DocSessionState | null) => docCapabilitiesOf(state, doc?.role);
  const titleEditable = useDocSessionValue(
    store,
    (snapshot) => capabilitiesOf(snapshot.state).titleEditable,
  );
  const roleChip = useDocSessionValue(store, (snapshot) => capabilitiesOf(snapshot.state).roleChip);
  const canComment = useDocSessionValue(
    store,
    (snapshot) => capabilitiesOf(snapshot.state).canComment,
  );
  const isOwner = doc?.isOwner === true;
  // Who may edit may share: the owner everything, another editor only the public link.
  // A Space's documents share through its members; decks and sheets only through a Space.
  const canShare = doc?.role === "edit" && spaceId === null && docKindOf(doc) === "doc";
  // Read again when the list hears the doc changed.
  const [details, setDetails, readDetailsAgain] = useDocDetails(
    entry.accountId,
    entry.workspace.id,
    doc?.id ?? "",
    canShare && doc !== undefined ? docDetailsVersion(doc) : null,
  );
  // Another editor sees only whether the link is on, never the owner's list.
  const audience = isOwner
    ? details === null
      ? null
      : audienceSummary(details.entries, details.hasPublicLink)
    : doc?.hasPublicLink === true
      ? "Public link"
      : null;
  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-4 px-4">
      <nav aria-label="Where this doc is" className="flex min-w-0 items-center gap-1.5">
        <DocsSidebarToggle />
        <SectionIcon
          aria-hidden="true"
          className="size-[15px] shrink-0 text-muted-foreground"
          strokeWidth={2}
        />
        <span className="max-w-48 shrink-0 truncate text-sm/5 text-muted-foreground">
          {sectionName}
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          strokeWidth={2.4}
          className="size-3 shrink-0 text-muted-foreground/50"
        />
        <span aria-current="page" className="truncate text-sm/5 font-semibold text-foreground">
          {docTitleOf(doc?.title ?? "")}
        </span>
      </nav>
      <div className="flex min-w-0 items-center gap-3">
        <DocPresence store={store} userId={entry.accountId} />
        <SyncWord store={store} />
        <RoleChip chip={roleChip} />
        {canShare && doc !== undefined ? (
          <>
            {audience === null ? null : (
              <p className="min-w-0 truncate text-[13px]/5 text-muted-foreground">{audience}</p>
            )}
            <DocShareButton
              entry={entry}
              title={doc.title}
              isOwner={isOwner}
              details={details}
              onDetails={setDetails}
              onOpen={readDetailsAgain}
              sources={shareSources}
            />
          </>
        ) : null}
        {spaceId !== null && readOnly ? (
          <Button
            variant="outline"
            className="h-7 gap-1.5 rounded-[7px] px-3 text-sm/5 font-medium"
            aria-haspopup="dialog"
            disabled={onPrivateCopy === null}
            onClick={() => onPrivateCopy?.()}
          >
            Take a private copy
          </Button>
        ) : spaceId !== null ? (
          <Button
            className="h-7 rounded-[7px] px-3 text-sm/5 font-semibold"
            aria-haspopup="dialog"
            onClick={() => docs.showSpaceMembers(spaceId)}
          >
            Share
          </Button>
        ) : null}
        {comments === null || !canComment ? null : <CommentsButton {...comments} />}
        {doc !== undefined &&
        (hasDocActions(doc, role, docs, titleEditable) ||
          onHistory !== null ||
          (onImportFiles !== null && titleEditable) ||
          spaceId !== null) ? (
          <RowMenu label="Doc options" className="size-7 text-muted-foreground [&_svg]:size-4">
            {(then) => (
              <>
                {spaceId === null ? null : (
                  <>
                    <DropdownMenuItem
                      disabled={onPrivateCopy === null}
                      onSelect={() => {
                        if (onPrivateCopy !== null) then(onPrivateCopy);
                      }}
                    >
                      Take a private copy to Studio
                    </DropdownMenuItem>
                    {hasDocActions(doc, role, docs, titleEditable) ||
                    onHistory !== null ||
                    (onImportFiles !== null && titleEditable) ? (
                      <DropdownMenuSeparator />
                    ) : null}
                  </>
                )}
                {onImportFiles === null || !titleEditable ? null : (
                  <>
                    <DropdownMenuItem onSelect={() => then(onImportFiles)}>
                      Import file…
                    </DropdownMenuItem>
                    {hasDocActions(doc, role, docs, titleEditable) || onHistory !== null ? (
                      <DropdownMenuSeparator />
                    ) : null}
                  </>
                )}
                <DocMenuItems
                  doc={doc}
                  folders={docs.workspace?.folders ?? []}
                  workspaceRole={role}
                  docs={docs}
                  then={then}
                  ask={setDialog}
                  onRename={titleEditable ? onRename : null}
                  onHistory={onHistory}
                />
              </>
            )}
          </RowMenu>
        ) : null}
      </div>
      <DocDialogs request={dialog} docs={docs} onClose={() => setDialog(null)} />
    </header>
  );
}

/** Opens and closes the comments beside the doc; the open count beside its bubble. */
function CommentsButton({
  open,
  count,
  onToggle,
}: {
  open: boolean;
  count: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={count > 0 ? `Comments, ${count} open` : "Comments"}
      aria-pressed={open}
      onClick={onToggle}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[13px]/5 font-medium text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
        open && "bg-muted text-foreground",
      )}
    >
      <MessageCircleIcon aria-hidden="true" className="size-4 shrink-0" strokeWidth={2} />
      {count > 0 ? <span aria-hidden="true">{count}</span> : null}
    </button>
  );
}

/** "You can view" or "You can comment", for who may not edit. */
export function RoleChip({
  chip,
  commentWords = "You can comment",
}: {
  chip: "view" | "comment" | null;
  commentWords?: string;
}) {
  if (chip === null) {
    return null;
  }
  const Icon = chip === "view" ? EyeIcon : MessageSquareIcon;
  return (
    <p className="flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] bg-muted px-2.5 text-[13px]/5 font-medium whitespace-nowrap text-foreground">
      <Icon aria-hidden="true" className="size-[15px] shrink-0 text-muted-foreground" />
      {chip === "view" ? "You can view" : commentWords}
    </p>
  );
}
