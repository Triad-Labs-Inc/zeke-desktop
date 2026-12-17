import { formatFileSize } from "@zeke/shared/fileSizes";
import {
  ChevronDownIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  HistoryIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
  Table2Icon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import {
  type FilePreviewActions,
  type FilePreviewSource,
  resolveRegisteredViewer,
  viewerSupportsZoom,
} from "./file-preview-types.ts";
import { PdfPreview } from "./pdf-preview.tsx";
import { PptxViewer } from "./pptx-viewer.tsx";
import { TextPreview } from "./text-preview.tsx";
import { XlsxViewer } from "./xlsx-viewer.tsx";

const minPaneWidthPx = 360;
const maxPaneWidthPx = 880;
const defaultPaneWidthPx = 520;
const minAdjacentWidthPx = 320;
const minZoom = 0.5;
const maxZoom = 2;

const clampWidth = (px: number, minWidth: number, maxWidth: number): number =>
  Math.max(minWidth, Math.min(maxWidth, px));
const clampZoom = (z: number): number =>
  Math.round(Math.max(minZoom, Math.min(maxZoom, z)) * 100) / 100;

function ImagePreviewStage({
  src,
  alt,
  zoom,
}: {
  readonly src: string;
  readonly alt: string;
  readonly zoom: number;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/20 p-6">
      <img
        src={src}
        alt={alt}
        style={{ transform: `scale(${zoom})`, transformOrigin: "center center" }}
        className="max-h-full max-w-full rounded-md border border-border object-contain transition-transform"
      />
    </div>
  );
}

function ByteBackedImage({
  bytes,
  mimeType,
  alt,
  zoom,
}: {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly alt: string;
  readonly zoom: number;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") {
      return undefined;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    void Promise.resolve().then(() => {
      if (cancelled) {
        return;
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      objectUrl = URL.createObjectURL(new Blob([copy], { type: mimeType }));
      setUrl(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl !== null && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [bytes, mimeType]);

  if (url === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
        <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
        Loading image…
      </div>
    );
  }

  return <ImagePreviewStage src={url} alt={alt} zoom={zoom} />;
}

function PreviewFallbackCard({
  title,
  description,
  actions,
  busy,
}: {
  readonly title: string;
  readonly description: string;
  readonly actions: FilePreviewActions;
  readonly busy: boolean;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-[13.5px]/5 font-medium text-foreground">{title}</p>
      <p className="max-w-sm text-[12.5px]/5 text-muted-foreground">{description}</p>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        {actions.onOpenExternal !== undefined ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={busy}
            onClick={() => {
              void actions.onOpenExternal?.();
            }}
            className="gap-1.5"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            Open in app
          </Button>
        ) : null}
        {actions.onReveal !== undefined ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={busy}
            onClick={() => {
              void actions.onReveal?.();
            }}
            className="gap-1.5"
          >
            <FolderOpenIcon aria-hidden="true" className="size-3.5" />
            Show in Finder
          </Button>
        ) : null}
        {actions.onSaveCopy !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="md"
            disabled={busy}
            onClick={() => {
              void actions.onSaveCopy?.();
            }}
            className="gap-1.5"
          >
            <DownloadIcon aria-hidden="true" className="size-3.5" />
            Save copy
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Shared read-only side-by-side File Preview Shell:
 * - Wide containers render a resizable split pane beside chats or files.
 * - Narrow containers (`< minAdjacentWidthPx + minPaneWidthPx`) automatically
 *   switch to a full-pane compact overlay so adjacent views are never crushed.
 * - Tolerates `0px` parent measurements (e.g., hidden columns under Settings).
 */
export interface FilePreviewDisclosure {
  readonly title: string;
  readonly warnings: ReadonlyArray<string>;
  readonly onDismiss?: () => void;
}

export function FilePreviewShell({
  source,
  actions,
  busy = false,
  customViewer,
  customViewerHasHeader = false,
  notice,
  disclosure,
}: {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy?: boolean;
  readonly customViewer?: ReactNode | undefined;
  /** The custom viewer draws its own header and file actions, such as the Slides editor. */
  readonly customViewerHasHeader?: boolean;
  readonly notice?: string | undefined;
  readonly disclosure?: FilePreviewDisclosure | undefined;
}) {
  const asideRef = useRef<HTMLElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(defaultPaneWidthPx);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const dragStateRef = useRef<{ readonly startX: number; readonly startWidth: number } | null>(
    null,
  );

  useEffect(() => {
    const parent = asideRef.current?.parentElement;
    if (parent === null || parent === undefined || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect.width;
      const measured = Math.round(
        entryWidth !== undefined && entryWidth > 0 ? entryWidth : parent.clientWidth,
      );
      if (measured > 0) {
        setContainerWidth(measured);
      }
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const hasMeasurement = containerWidth !== null && containerWidth > 0;
  const isCompactLayout = hasMeasurement && containerWidth < minAdjacentWidthPx + minPaneWidthPx;
  const maxSplitWidth = hasMeasurement
    ? Math.max(minPaneWidthPx, Math.min(maxPaneWidthPx, containerWidth - minAdjacentWidthPx))
    : maxPaneWidthPx;
  const effectiveWidth = clampWidth(paneWidth, minPaneWidthPx, maxSplitWidth);

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isCompactLayout) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragStateRef.current = { startX: event.clientX, startWidth: effectiveWidth };
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag === null) {
      return;
    }
    const delta = drag.startX - event.clientX;
    setPaneWidth(clampWidth(drag.startWidth + delta, minPaneWidthPx, maxSplitWidth));
  };

  const handleResizePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current !== null) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      dragStateRef.current = null;
    }
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPaneWidth((prev) => clampWidth(prev + 24, minPaneWidthPx, maxSplitWidth));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPaneWidth((prev) => clampWidth(prev - 24, minPaneWidthPx, maxSplitWidth));
    }
  };

  const onClose = actions.onClose;
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector(
          '[role="menu"], [role="dialog"], [role="alertdialog"], [data-state="open"]',
        ) !== null
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const viewer = resolveRegisteredViewer(
    source.mimeType,
    source.subtitlePath ?? source.displayName,
  );
  const supportsZoom = customViewer === undefined && viewerSupportsZoom(viewer);
  const versions = source.versions ?? [];
  const activeVersionNumber =
    source.activeVersionNumber ?? versions.find((v) => v.isLatest)?.versionNumber ?? null;
  const isHistorical =
    source.isHistorical === true ||
    (activeVersionNumber !== null &&
      versions.some((v) => v.isLatest && v.versionNumber !== activeVersionNumber));
  const displaySizeBytes =
    source.loaded.status === "ready" ? source.loaded.sizeBytes : source.sizeBytes;

  return (
    <aside
      ref={asideRef}
      aria-label={`Preview of ${source.displayName}`}
      data-preview-layout={isCompactLayout ? "compact" : "split"}
      style={isCompactLayout ? undefined : { width: `${effectiveWidth}px` }}
      className={
        isCompactLayout
          ? "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l border-border bg-background"
          : "relative flex min-h-0 shrink-0 flex-col border-l border-border bg-background"
      }
    >
      {!isCompactLayout ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize file preview"
          aria-valuemin={minPaneWidthPx}
          aria-valuemax={maxSplitWidth}
          aria-valuenow={effectiveWidth}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          onKeyDown={handleResizeKeyDown}
          className="absolute top-0 bottom-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30 focus-visible:bg-ring/50 focus-visible:outline-none"
        />
      ) : null}

      {customViewer !== undefined && customViewerHasHeader ? null : (
        <header className="flex shrink-0 flex-col gap-2 border-b border-border bg-card px-3.5 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-[13.5px]/5 font-semibold text-foreground">
                {source.displayName}
              </h2>
              <p className="truncate text-[11.5px]/4 text-muted-foreground">
                <span>{formatFileSize(displaySizeBytes)}</span>
                {activeVersionNumber !== null ? <span> · v{activeVersionNumber}</span> : null}
                {isHistorical ? <span> · Read-only version</span> : null}
                {source.subtitlePath !== undefined && source.subtitlePath !== source.displayName ? (
                  <span> · {source.subtitlePath}</span>
                ) : null}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {versions.length > 0 && actions.onSelectVersion !== undefined ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="md"
                        aria-label={`Version history for ${source.displayName}`}
                        className="h-7 gap-1 px-2 text-[11.5px]/4"
                      />
                    }
                  >
                    <HistoryIcon aria-hidden="true" className="size-3.5" />
                    {activeVersionNumber !== null ? `v${activeVersionNumber}` : "Versions"}
                    <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup
                      value={activeVersionNumber !== null ? String(activeVersionNumber) : ""}
                      onValueChange={(nextValue) => {
                        const parsed = Number(nextValue);
                        if (Number.isInteger(parsed)) {
                          actions.onSelectVersion?.(parsed);
                        }
                      }}
                    >
                      <DropdownMenuLabel>Versions ({versions.length})</DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {versions.map((v) => (
                        <DropdownMenuRadioItem
                          key={v.versionNumber}
                          value={String(v.versionNumber)}
                          label={`v${v.versionNumber}`}
                          closeOnSelect
                        >
                          <span className="font-medium">v{v.versionNumber}</span>
                          <span className="ml-auto text-[11px] text-muted-foreground">
                            {v.isLatest
                              ? "Latest"
                              : v.isInitial
                                ? "Original"
                                : formatFileSize(v.sizeBytes)}
                          </span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}

              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label="Close preview"
                onClick={actions.onClose}
                className="size-7 p-0"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {supportsZoom ? (
              <div className="mr-1 inline-flex items-center gap-0.5 rounded-md border border-border bg-background px-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label="Zoom out"
                  disabled={zoom <= minZoom}
                  onClick={() => setZoom((z) => clampZoom(z - 0.25))}
                  className="size-5 p-0"
                >
                  <MinusIcon aria-hidden="true" className="size-3" />
                </Button>
                <span className="min-w-9 text-center text-[11px] tabular-nums text-muted-foreground">
                  {Math.round(zoom * 100)}%
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label="Zoom in"
                  disabled={zoom >= maxZoom}
                  onClick={() => setZoom((z) => clampZoom(z + 0.25))}
                  className="size-5 p-0"
                >
                  <PlusIcon aria-hidden="true" className="size-3" />
                </Button>
              </div>
            ) : null}

            {actions.onOpenExternal !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onOpenExternal?.();
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <ExternalLinkIcon aria-hidden="true" />
                Open in app
              </Button>
            ) : null}

            {actions.onReveal !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onReveal?.();
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <FolderOpenIcon aria-hidden="true" />
                Show in Finder
              </Button>
            ) : null}

            {actions.onSaveCopy !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onSaveCopy?.();
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <DownloadIcon aria-hidden="true" />
                Save copy
              </Button>
            ) : null}

            {actions.onEditAsSheet !== undefined ? (
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onEditAsSheet?.();
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <Table2Icon aria-hidden="true" />
                Edit as Studio Sheet
              </Button>
            ) : null}

            {actions.onStartNewChat !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onStartNewChat?.();
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <MessageSquarePlusIcon aria-hidden="true" />
                New chat
              </Button>
            ) : null}

            {source.sourceChat?.status === "active" && actions.onOpenSourceChat !== undefined ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={() => {
                  if (source.sourceChat?.status === "active") {
                    actions.onOpenSourceChat?.(source.sourceChat.chatId);
                  }
                }}
                className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <MessageSquareIcon aria-hidden="true" />
                Open source chat
              </Button>
            ) : source.sourceChat?.status === "deleted" ? (
              <span className="px-1.5 text-[11px] text-muted-foreground">
                Source conversation deleted
              </span>
            ) : null}

            {isHistorical &&
            activeVersionNumber !== null &&
            actions.onRestoreVersion !== undefined ? (
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={busy}
                onClick={() => {
                  void actions.onRestoreVersion?.(activeVersionNumber);
                }}
                className="ml-auto h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
              >
                <RotateCcwIcon aria-hidden="true" />
                Restore v{activeVersionNumber}
              </Button>
            ) : null}
          </div>
        </header>
      )}

      {notice !== undefined ? (
        <div
          role="status"
          className="shrink-0 border-b border-border bg-muted/40 px-3.5 py-2 text-[12px]/4 text-muted-foreground"
        >
          {notice}
        </div>
      ) : null}

      {disclosure !== undefined && disclosure.warnings.length > 0 ? (
        <div
          role="status"
          data-testid="file-preview-disclosure"
          className="flex shrink-0 items-start justify-between gap-2 border-b border-border bg-amber-500/10 px-3.5 py-2 text-[12px]/4 text-foreground"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium text-foreground">{disclosure.title}</p>
            <ul className="space-y-0.5 text-[11.5px]/4 text-muted-foreground">
              {disclosure.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
          {disclosure.onDismiss !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label="Dismiss compatibility notes"
              onClick={disclosure.onDismiss}
              className="size-6 shrink-0 p-0 [&_svg]:size-3.5"
            >
              <XIcon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {source.loaded.status === "loading" || source.loaded.status === "idle" ? (
          <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
            <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Loading preview…
          </div>
        ) : source.loaded.status === "error" ? (
          <PreviewFallbackCard
            title="Preview not available"
            description={source.loaded.message}
            actions={actions}
            busy={busy}
          />
        ) : customViewer !== undefined ? (
          customViewer
        ) : viewer === "unsupported" ? (
          <PreviewFallbackCard
            title="Preview not available"
            description={`Inline preview is not available for ${source.displayName}. Open it in another app, show it in Finder, or save a copy.`}
            actions={actions}
            busy={busy}
          />
        ) : viewer === "image" ? (
          <ByteBackedImage
            key={`${source.id}:${activeVersionNumber ?? "latest"}:${source.loaded.versionId ?? "live"}`}
            bytes={source.loaded.bytes}
            mimeType={source.loaded.mimeType}
            alt={source.displayName}
            zoom={zoom}
          />
        ) : viewer === "pdf" ? (
          <PdfPreview
            key={`${source.id}:${activeVersionNumber ?? "latest"}:${source.loaded.versionId ?? "live"}`}
            bytes={source.loaded.bytes}
            zoom={zoom}
            onOpenExternal={actions.onOpenExternal}
          />
        ) : viewer === "pptx" ? (
          <PptxViewer
            key={`${source.id}:${activeVersionNumber ?? "latest"}:${source.loaded.versionId ?? "live"}`}
            bytes={source.loaded.bytes}
            {...(source.loaded.companionPdfBytes !== undefined
              ? { companionPdfBytes: source.loaded.companionPdfBytes }
              : {})}
            zoom={zoom}
            onOpenExternal={actions.onOpenExternal}
          />
        ) : viewer === "xlsx" ? (
          <XlsxViewer
            key={`${source.id}:${activeVersionNumber ?? "latest"}:${source.loaded.versionId ?? "live"}`}
            bytes={source.loaded.bytes}
            zoom={zoom}
            busy={busy}
            onOpenExternal={actions.onOpenExternal}
            onEditAsSheet={actions.onEditAsSheet}
          />
        ) : (
          <TextPreview
            bytes={source.loaded.bytes}
            mode={viewer}
            relativePath={source.subtitlePath ?? source.displayName}
          />
        )}
      </div>
    </aside>
  );
}
