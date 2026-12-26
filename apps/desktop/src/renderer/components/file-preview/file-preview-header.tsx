import { formatFileSize } from "@zeke/shared/fileSizes";
import { nativeStudioDocumentKindOf } from "@zeke/shared/studioDisplayNames";
import type { StudioDocumentKind } from "@zeke/shared/studioDocumentContracts";
import { EllipsisIcon, LockIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { createContext, type Dispatch, type ReactNode, type SetStateAction, use } from "react";
import { DownloadButton } from "../download-menu.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import type { FilePreviewActions, FilePreviewSource } from "./file-preview-types.ts";

const minZoom = 0.5;
const maxZoom = 2;

const clampZoom = (z: number): number =>
  Math.round(Math.max(minZoom, Math.min(maxZoom, z)) * 100) / 100;

/** What a narrow pane has no room for. */
const foldedClass = "shrink-0 @max-[34rem]/file-header:hidden";

const menuNouns: Readonly<Record<StudioDocumentKind, string>> = {
  doc: "doc",
  slides: "deck",
  sheets: "sheet",
  whiteboard: "whiteboard",
};

export interface FilePreviewDisclosure {
  readonly title: string;
  readonly warnings: ReadonlyArray<string>;
  readonly onDismiss?: () => void;
}

/** What the shell knows of the open file, for the header wherever it is drawn. */
export interface FilePreviewHeaderValue {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy: boolean;
  /** The host's own controls before Close, such as Expand. */
  readonly trail: ReactNode;
  /** What to say of the file, under its header. */
  readonly notice: string | undefined;
  readonly disclosure: FilePreviewDisclosure | undefined;
}

/**
 * Lets a viewer draw the header itself, with its own title, line and buttons
 * in it: one row for the file and what can be done with it, never two.
 */
export const FilePreviewHeaderContext = createContext<FilePreviewHeaderValue | null>(null);

/** Zoom out, how large, and zoom in, for a file that has nothing else to size it by. */
function ZoomControl({
  zoom,
  onZoomChange,
}: {
  readonly zoom: number;
  readonly onZoomChange: Dispatch<SetStateAction<number>>;
}) {
  return (
    <div className="inline-flex h-8 items-center gap-0.5 rounded-sm border border-input bg-quiet-button px-1">
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Zoom out"
        disabled={zoom <= minZoom}
        onClick={() => onZoomChange((z) => clampZoom(z - 0.25))}
      >
        <MinusIcon aria-hidden="true" className="size-3" />
      </Button>
      <span className="min-w-9 text-center text-xs text-muted-foreground tabular-nums">
        {Math.round(zoom * 100)}%
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Zoom in"
        disabled={zoom >= maxZoom}
        onClick={() => onZoomChange((z) => clampZoom(z + 0.25))}
      >
        <PlusIcon aria-hidden="true" className="size-3" />
      </Button>
    </div>
  );
}

function FileMenu({
  source,
  actions,
  busy,
  items,
}: Pick<FilePreviewHeaderValue, "source" | "actions" | "busy"> & { readonly items: ReactNode }) {
  const { onOpenExternal, onReveal, onSaveCopy, onStartNewChat, onOpenSourceChat } = actions;
  const { sourceChat } = source;
  const kind = nativeStudioDocumentKindOf(source.subtitlePath ?? source.displayName);
  const fileItems = [
    { label: "Open in app", run: onOpenExternal },
    { label: "Show in Finder", run: onReveal },
    { label: "Save a copy", run: onSaveCopy },
  ].filter(({ run }) => run !== undefined);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="File options"
            className="text-muted-foreground"
          />
        }
      >
        <EllipsisIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-58">
        {fileItems.map(({ label, run }) => (
          <DropdownMenuItem key={label} disabled={busy} onSelect={() => void run?.()}>
            {label}
          </DropdownMenuItem>
        ))}
        {fileItems.length > 0 ? <DropdownMenuSeparator /> : null}
        {onStartNewChat === undefined ? null : (
          <DropdownMenuItem disabled={busy} onSelect={() => void onStartNewChat()}>
            {`New thread with this ${kind === null ? "file" : menuNouns[kind]}`}
          </DropdownMenuItem>
        )}
        {sourceChat?.status === "active" && onOpenSourceChat !== undefined ? (
          <DropdownMenuItem onSelect={() => onOpenSourceChat(sourceChat.chatId)}>
            Open the thread that made it
          </DropdownMenuItem>
        ) : sourceChat?.status === "deleted" ? (
          <DropdownMenuItem disabled>The thread that made it was deleted</DropdownMenuItem>
        ) : null}
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Disclosure({ title, warnings, onDismiss }: FilePreviewDisclosure) {
  return (
    <div
      role="status"
      data-testid="file-preview-disclosure"
      className="flex shrink-0 items-start justify-between gap-2 border-b border-border bg-amber-500/10 px-3.5 py-2 text-xs text-foreground"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="font-medium text-foreground">{title}</p>
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      </div>
      {onDismiss !== undefined ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss note"
          onClick={onDismiss}
          className="shrink-0 [&_svg]:size-3.5"
        >
          <XIcon aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

/** What to say of the open file: under its header, or above a viewer with a header of its own. */
export function FilePreviewNotes({
  notice,
  disclosure,
}: Pick<FilePreviewHeaderValue, "notice" | "disclosure">) {
  return (
    <>
      {notice !== undefined ? (
        <div
          role="status"
          className="shrink-0 border-b border-border bg-muted/40 px-3.5 py-2 text-xs text-muted-foreground"
        >
          {notice}
        </div>
      ) : null}
      {disclosure !== undefined && disclosure.warnings.length > 0 ? (
        <Disclosure {...disclosure} />
      ) : null}
    </>
  );
}

/**
 * The one row above an open file: its title over where it is and who can see
 * it, the buttons people reach for, and everything else in the ⋯ menu. In a
 * narrow pane the buttons drop words (`@…/file-header:`) before the title goes.
 */
export function FilePreviewHeader({
  title,
  saving = null,
  published = null,
  buttons,
  menuItems,
  zoom,
  onZoomChange,
}: {
  /** The title a viewer reads in the file; its name otherwise. */
  readonly title?: string;
  /** The editor's word about saving (E28b): in a narrow pane "Only you" gives way to it. */
  readonly saving?: ReactNode;
  /** Where the file was published. */
  readonly published?: ReactNode;
  /** The viewer's own buttons, such as Publish to a Space. */
  readonly buttons?: ReactNode;
  /** The viewer's own items at the end of the ⋯ menu. */
  readonly menuItems?: ReactNode;
  readonly zoom?: number;
  /** Left out for a file that cannot be sized. */
  readonly onZoomChange?: Dispatch<SetStateAction<number>> | undefined;
}) {
  const value = use(FilePreviewHeaderContext);
  if (value === null) {
    return null;
  }
  const { source, actions, busy, trail, notice, disclosure } = value;
  const { displayName, subtitlePath, loaded } = source;
  const shownTitle = title ?? displayName;
  const path = subtitlePath ?? displayName;
  const size = formatFileSize(loaded.status === "ready" ? loaded.sizeBytes : source.sizeBytes);
  // A Studio document's path (`q3-board-deck.slides.json`) is never shown: its title is.
  const isZekes = nativeStudioDocumentKindOf(path) !== null;
  const where = isZekes
    ? "Studio"
    : title !== undefined
      ? displayName
      : path === displayName
        ? size
        : `${size} · ${path}`;
  const { download, onEditAsSheet } = actions;
  return (
    <>
      <header className="@container/file-header shrink-0 border-b border-pane-border bg-background">
        <div className="flex h-[52px] items-center justify-between gap-2 px-3.5">
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 title={shownTitle} className="truncate text-heading font-semibold text-foreground">
              {shownTitle}
            </h2>
            <p className="flex min-w-0 items-center gap-[5px] text-xs text-muted-foreground">
              <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
              <span title={where} className={isZekes ? foldedClass : "min-w-0 truncate"}>
                {where}
              </span>
              <span aria-hidden="true" className={isZekes ? foldedClass : undefined}>
                ·
              </span>
              <span className={saving === null ? "shrink-0" : foldedClass}>Only you</span>
              {saving === null ? null : (
                <>
                  <span aria-hidden="true" className={foldedClass}>
                    ·
                  </span>
                  {saving}
                </>
              )}
              {published === null ? null : (
                <>
                  <span aria-hidden="true">·</span>
                  {published}
                </>
              )}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 @max-[34rem]/file-header:gap-1">
            {onZoomChange === undefined || zoom === undefined ? null : (
              <ZoomControl zoom={zoom} onZoomChange={onZoomChange} />
            )}
            {onEditAsSheet === undefined ? null : (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                aria-label="Edit as Studio Sheet"
                onClick={() => void onEditAsSheet()}
              >
                <span>
                  Edit
                  <span className="@max-[34rem]/file-header:hidden"> as Studio Sheet</span>
                </span>
              </Button>
            )}
            {download === undefined ? null : (
              <DownloadButton
                kind={download.kind}
                variant="outline"
                size="default"
                foldsWords
                disabled={busy}
                onDownload={download.run}
              />
            )}
            {buttons}
            {trail}
            <FileMenu source={source} actions={actions} busy={busy} items={menuItems} />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close preview"
              onClick={actions.onClose}
              className="text-muted-foreground"
            >
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>
      <FilePreviewNotes notice={notice} disclosure={disclosure} />
    </>
  );
}
