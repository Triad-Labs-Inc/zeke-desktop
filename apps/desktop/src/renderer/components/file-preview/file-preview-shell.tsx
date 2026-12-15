import { formatFileSize } from "@zeke/shared/fileSizes";
import {
  ChevronDownIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  HistoryIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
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
const maxPaneWidthPx = 920;
const defaultPaneWidthPx = 560;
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
        className="max-h-full max-w-full rounded-md border border-border object-contain shadow-sm transition-transform"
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

/**
 * Shared read-only side-by-side File Preview Shell (designed to serve Studio,
 * Chat attachments, and Docs). Mounts a single resizable split pane dispatching
 * to the Viewer Registry (`PDF`, `XLSX`, `PPTX`, `Images`, `Markdown`, `CSV`,
 * `Text`) without unmounting or disturbing the adjacent composer or stream.
 */
export function FilePreviewShell({
  source,
  actions,
  busy = false,
}: {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy?: boolean;
}) {
  const asideRef = useRef<HTMLElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(defaultPaneWidthPx);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const dragStateRef = useRef<{ readonly startX: number; readonly startWidth: number } | null>(
    null,
  );

  useEffect(() => {
    const parent = asideRef.current?.parentElement;
    if (parent === null || parent === undefined) {
      return undefined;
    }
    if (typeof ResizeObserver === "undefined") {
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

  const hasContainerMeasurement = containerWidth !== null && containerWidth > 0;
  // On narrow windows where split view cannot leave `minAdjacentWidthPx` for the
  // chat/editor beside the preview, switch to an inset overlay so controls never clip.
  const isOverlay = hasContainerMeasurement && containerWidth < minPaneWidthPx + minAdjacentWidthPx;
  const effectiveMinWidth = hasContainerMeasurement
    ? Math.min(minPaneWidthPx, containerWidth)
    : minPaneWidthPx;
  const effectiveMaxWidth = !hasContainerMeasurement
    ? maxPaneWidthPx
    : isOverlay
      ? Math.min(maxPaneWidthPx, containerWidth)
      : Math.min(maxPaneWidthPx, Math.max(minPaneWidthPx, containerWidth - minAdjacentWidthPx));
  const effectiveWidth = clampWidth(paneWidth, effectiveMinWidth, effectiveMaxWidth);

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragStateRef.current = { startX: event.clientX, startWidth: effectiveWidth };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag === null) {
      return;
    }
    setPaneWidth(
      clampWidth(
        drag.startWidth + (drag.startX - event.clientX),
        effectiveMinWidth,
        effectiveMaxWidth,
      ),
    );
  };

  const endResizeDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current !== null) {
      dragStateRef.current = null;
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPaneWidth(clampWidth(effectiveWidth + 32, effectiveMinWidth, effectiveMaxWidth));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPaneWidth(clampWidth(effectiveWidth - 32, effectiveMinWidth, effectiveMaxWidth));
    }
  };

  return (
    <aside
      ref={asideRef}
      aria-label={`Preview: ${source.displayName}`}
      data-layout={isOverlay ? "overlay" : "split"}
      style={{ width: `${effectiveWidth}px` }}
      className={
        isOverlay
          ? "absolute inset-y-0 right-0 z-30 flex min-h-0 flex-col border-l border-border bg-background shadow-lg"
          : "relative flex min-h-0 shrink-0 flex-col border-l border-border bg-background"
      }
    >
      {/* Drag / keyboard resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize file preview"
        aria-valuemin={effectiveMinWidth}
        aria-valuemax={effectiveMaxWidth}
        aria-valuenow={effectiveWidth}
        tabIndex={0}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={endResizeDrag}
        onPointerCancel={endResizeDrag}
        onKeyDown={handleResizeKeyDown}
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-ring/30 focus-visible:bg-ring/50 focus-visible:outline-none"
      />
      <FilePreviewShellContent
        key={`${source.id}:${source.activeVersionNumber ?? "single"}`}
        source={source}
        actions={actions}
        busy={busy}
      />
    </aside>
  );
}

function FilePreviewShellContent({
  source,
  actions,
  busy,
}: {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy: boolean;
}) {
  const viewer = resolveRegisteredViewer(
    source.mimeType,
    source.subtitlePath ?? source.displayName,
  );
  const supportsZoom = viewerSupportsZoom(viewer);
  const [zoom, setZoom] = useState(1);

  const imageUsesUrl = viewer === "image" && source.imageUrl !== undefined;
  const needsBytes =
    viewer === "pdf" ||
    viewer === "xlsx" ||
    viewer === "pptx" ||
    viewer === "markdown" ||
    viewer === "csv" ||
    viewer === "code" ||
    viewer === "text" ||
    (viewer === "image" && !imageUsesUrl);

  const [loaded, setLoaded] = useState<
    | { readonly status: "idle" }
    | { readonly status: "loading" }
    | {
        readonly status: "ready";
        readonly bytes: Uint8Array;
        readonly companionPdfBytes?: Uint8Array;
      }
    | { readonly status: "error"; readonly message: string }
  >(() => (needsBytes ? { status: "loading" } : { status: "idle" }));

  const { id, activeVersionNumber, readBytes } = source;
  const hasReadBytes = readBytes !== undefined;
  const readBytesRef = useRef(readBytes);

  useEffect(() => {
    readBytesRef.current = readBytes;
  }, [readBytes]);

  useEffect(() => {
    if (!needsBytes || !hasReadBytes) {
      return undefined;
    }
    const reader = readBytesRef.current;
    if (reader === undefined) {
      return undefined;
    }
    let cancelled = false;

    reader(id, activeVersionNumber)
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (result.ok) {
          setLoaded({
            status: "ready",
            bytes: result.bytes,
            ...(result.companionPdfBytes !== undefined
              ? { companionPdfBytes: result.companionPdfBytes }
              : {}),
          });
        } else {
          setLoaded({ status: "error", message: result.message });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded({ status: "error", message: "Could not load file preview." });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [id, activeVersionNumber, needsBytes, hasReadBytes]);

  const versions = source.versions ?? [];
  const activeVersion =
    activeVersionNumber !== undefined
      ? versions.find((v) => v.versionNumber === activeVersionNumber)
      : undefined;
  const isHistorical = activeVersion !== undefined && !activeVersion.isLatest;
  const effectiveLoaded =
    needsBytes && readBytes === undefined
      ? ({ status: "error", message: "Preview bytes are unavailable for this file." } as const)
      : loaded;

  return (
    <>
      {/* Shared calm header bar */}
      <header className="flex flex-col gap-2 border-b border-border bg-card px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-[13px]/5 font-semibold text-foreground">
              {source.displayName}
            </h2>
            <p className="truncate text-[11px]/4 text-muted-foreground">
              {formatFileSize(activeVersion?.sizeBytes ?? source.sizeBytes)}
              {activeVersionNumber !== undefined ? ` · v${activeVersionNumber}` : ""}
              {source.subtitlePath !== undefined && source.subtitlePath !== source.displayName
                ? ` · ${source.subtitlePath}`
                : ""}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {versions.length > 1 &&
            activeVersionNumber !== undefined &&
            actions.onSelectVersion !== undefined ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      aria-label={`Preview version for ${source.displayName}`}
                      className="h-7 gap-1 px-2 text-[12px]/4 [&_svg]:size-3.5"
                    />
                  }
                >
                  <HistoryIcon aria-hidden="true" />v{activeVersionNumber}
                  <ChevronDownIcon aria-hidden="true" className="text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuRadioGroup
                    value={String(activeVersionNumber)}
                    onValueChange={(next) => {
                      const parsed = Number(next);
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
                              ? "Initial"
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
              aria-label="Close file preview"
              onClick={actions.onClose}
              className="h-7 w-7 p-0 [&_svg]:size-4"
            >
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Action & zoom controls row */}
        <div className="flex flex-wrap items-center gap-1">
          {supportsZoom ? (
            <div className="mr-1 inline-flex items-center gap-0.5 rounded-md border border-border bg-background px-1 py-0.5">
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label="Zoom out"
                disabled={zoom <= minZoom}
                onClick={() => setZoom((z) => clampZoom(z - 0.15))}
                className="h-5 w-5 p-0 [&_svg]:size-3"
              >
                <MinusIcon aria-hidden="true" />
              </Button>
              <button
                type="button"
                aria-label="Reset zoom"
                onClick={() => setZoom(1)}
                className="min-w-[38px] text-center text-[11px] tabular-nums text-muted-foreground hover:text-foreground"
              >
                {Math.round(zoom * 100)}%
              </button>
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label="Zoom in"
                disabled={zoom >= maxZoom}
                onClick={() => setZoom((z) => clampZoom(z + 0.15))}
                className="h-5 w-5 p-0 [&_svg]:size-3"
              >
                <PlusIcon aria-hidden="true" />
              </Button>
            </div>
          ) : null}

          {actions.onOpenConversation !== undefined ? (
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={busy}
              onClick={actions.onOpenConversation}
              className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
            >
              <MessageSquareIcon aria-hidden="true" />
              Open conversation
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
              Reveal
            </Button>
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
              Open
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

          {isHistorical &&
          activeVersionNumber !== undefined &&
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

      {/* Viewer body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {imageUsesUrl && source.imageUrl !== undefined ? (
          <ImagePreviewStage src={source.imageUrl} alt={source.displayName} zoom={zoom} />
        ) : viewer === "unsupported" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-[13px]/5 font-medium text-foreground">
              Inline preview is not available for this file type
            </p>
            <p className="max-w-xs text-[12px]/5 text-muted-foreground">
              Open externally or save a copy to view {source.displayName}.
            </p>
            {actions.onOpenExternal !== undefined ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => {
                  void actions.onOpenExternal?.();
                }}
              >
                Open externally
              </Button>
            ) : null}
          </div>
        ) : effectiveLoaded.status === "loading" || effectiveLoaded.status === "idle" ? (
          <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
            <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Loading preview…
          </div>
        ) : effectiveLoaded.status === "error" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="max-w-sm text-[13px]/5 text-muted-foreground">
              {effectiveLoaded.message}
            </p>
            {actions.onOpenExternal !== undefined ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => {
                  void actions.onOpenExternal?.();
                }}
              >
                Open externally
              </Button>
            ) : null}
          </div>
        ) : viewer === "image" ? (
          <ByteBackedImage
            bytes={effectiveLoaded.bytes}
            mimeType={source.mimeType}
            alt={source.displayName}
            zoom={zoom}
          />
        ) : viewer === "pdf" ? (
          <PdfPreview
            bytes={effectiveLoaded.bytes}
            zoom={zoom}
            onOpenExternal={actions.onOpenExternal}
          />
        ) : viewer === "xlsx" ? (
          <XlsxViewer
            bytes={effectiveLoaded.bytes}
            zoom={zoom}
            onOpenExternal={actions.onOpenExternal}
          />
        ) : viewer === "pptx" ? (
          <PptxViewer
            bytes={effectiveLoaded.bytes}
            companionPdfBytes={effectiveLoaded.companionPdfBytes}
            zoom={zoom}
            onOpenExternal={actions.onOpenExternal}
          />
        ) : viewer === "markdown" || viewer === "csv" || viewer === "code" || viewer === "text" ? (
          <TextPreview
            bytes={effectiveLoaded.bytes}
            mode={viewer}
            relativePath={source.subtitlePath ?? source.displayName}
          />
        ) : null}
      </div>
    </>
  );
}
