import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath } from "@zeke/shared/studioDisplayNames";
import {
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MinusIcon,
  PlusIcon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { DownloadButton } from "../download-menu.tsx";
import { Button } from "../ui/button.tsx";
import type { FilePreviewActions, FilePreviewSource } from "./file-preview-types.ts";

const minZoom = 0.5;
const maxZoom = 2;

const clampZoom = (z: number): number =>
  Math.round(Math.max(minZoom, Math.min(maxZoom, z)) * 100) / 100;

/** The preview's name and size, its file actions, and close. No revision numbers or pickers. */
export function FilePreviewHeader({
  source,
  actions,
  busy,
  displaySizeBytes,
  supportsZoom,
  zoom,
  onZoomChange: setZoom,
  headerTrail,
}: {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy: boolean;
  readonly displaySizeBytes: number;
  readonly supportsZoom: boolean;
  readonly zoom: number;
  readonly onZoomChange: Dispatch<SetStateAction<number>>;
  /** The host's own controls before Close, such as Expand. */
  readonly headerTrail?: ReactNode;
}) {
  // A Studio document's path (`q3-board-deck.slides.json`) is never shown: its title is.
  const shownPath =
    source.subtitlePath !== undefined &&
    source.subtitlePath !== source.displayName &&
    !isNativeStudioDocumentPath(source.subtitlePath)
      ? source.subtitlePath
      : undefined;
  return (
    <header className="flex shrink-0 flex-col gap-2 border-b border-pane-border bg-background px-3.5 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">{source.displayName}</h2>
          <p className="truncate text-xs text-muted-foreground">
            <span>{formatFileSize(displaySizeBytes)}</span>
            {shownPath !== undefined ? <span> · {shownPath}</span> : null}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {headerTrail}

          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close preview"
            onClick={actions.onClose}
          >
            <XIcon aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {supportsZoom ? (
          <div className="mr-1 inline-flex items-center gap-0.5 rounded-md border border-input bg-quiet-button px-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Zoom out"
              disabled={zoom <= minZoom}
              onClick={() => setZoom((z) => clampZoom(z - 0.25))}
            >
              <MinusIcon aria-hidden="true" className="size-3" />
            </Button>
            <span className="min-w-9 text-center text-xs tabular-nums text-muted-foreground">
              {Math.round(zoom * 100)}%
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Zoom in"
              disabled={zoom >= maxZoom}
              onClick={() => setZoom((z) => clampZoom(z + 0.25))}
            >
              <PlusIcon aria-hidden="true" className="size-3" />
            </Button>
          </div>
        ) : null}

        {actions.onOpenExternal !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              void actions.onOpenExternal?.();
            }}
            className="gap-1"
          >
            <ExternalLinkIcon aria-hidden="true" />
            Open in app
          </Button>
        ) : null}

        {actions.onReveal !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              void actions.onReveal?.();
            }}
            className="gap-1"
          >
            <FolderOpenIcon aria-hidden="true" />
            Show in Finder
          </Button>
        ) : null}

        {actions.onSaveCopy !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              void actions.onSaveCopy?.();
            }}
            className="gap-1"
          >
            <DownloadIcon aria-hidden="true" />
            Save copy
          </Button>
        ) : null}

        {actions.download !== undefined ? (
          <DownloadButton
            kind={actions.download.kind}
            disabled={busy}
            onDownload={actions.download.run}
          />
        ) : null}

        {actions.onEditAsSheet !== undefined ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => {
              void actions.onEditAsSheet?.();
            }}
            className="gap-1"
          >
            <Table2Icon aria-hidden="true" />
            Edit as Studio Sheet
          </Button>
        ) : null}

        {actions.onStartNewChat !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              void actions.onStartNewChat?.();
            }}
            className="gap-1"
          >
            <MessageSquarePlusIcon aria-hidden="true" />
            New chat
          </Button>
        ) : null}

        {source.sourceChat?.status === "active" && actions.onOpenSourceChat !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              if (source.sourceChat?.status === "active") {
                actions.onOpenSourceChat?.(source.sourceChat.chatId);
              }
            }}
            className="gap-1"
          >
            <MessageSquareIcon aria-hidden="true" />
            Open source chat
          </Button>
        ) : source.sourceChat?.status === "deleted" ? (
          <span className="px-1.5 text-xs text-muted-foreground">Source conversation deleted</span>
        ) : null}
      </div>
    </header>
  );
}
