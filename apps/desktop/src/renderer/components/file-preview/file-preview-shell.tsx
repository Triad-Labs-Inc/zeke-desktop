import {
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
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
import { isEditableTarget } from "../../lib/editableTarget.ts";
import { escapeClosesPreview } from "../../lib/previewEscape.ts";
import {
  type FilePreviewActions,
  type FilePreviewSource,
  isHistoricalPreview,
  previewActiveVersionNumber,
  resolveRegisteredViewer,
  viewerSupportsZoom,
} from "./file-preview-types.ts";
import { FilePreviewHeader } from "./file-preview-header.tsx";
import { PdfPreview } from "./pdf-preview.tsx";
import { PptxViewer } from "./pptx-viewer.tsx";
import { TextPreview } from "./text-preview.tsx";
import { XlsxViewer } from "./xlsx-viewer.tsx";

const minPaneWidthPx = 360;
/** The widest pane before its parent is measured, and the widest a default ratio asks for. */
const maxPaneWidthPx = 880;
const defaultPaneWidthPx = 520;
const minAdjacentWidthPx = 320;

const clampWidth = (px: number, minWidth: number, maxWidth: number): number =>
  Math.max(minWidth, Math.min(maxWidth, px));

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
  defaultWidthRatio,
  expanded = false,
  onToggleExpand,
  focusBanner,
  headerTrail,
}: {
  readonly source: FilePreviewSource;
  readonly actions: FilePreviewActions;
  readonly busy?: boolean;
  readonly customViewer?: ReactNode | undefined;
  /**
   * The custom viewer draws its own header, file actions and close, such as
   * the Slides editor, and handles Escape itself.
   */
  readonly customViewerHasHeader?: boolean;
  readonly notice?: string | undefined;
  readonly disclosure?: FilePreviewDisclosure | undefined;
  /**
   * The pane's share of its parent until the divider is moved, such as
   * 0.6 for a deck or a sheet. Left out, the pane opens at 520px.
   */
  readonly defaultWidthRatio?: number | undefined;
  /** The pane fills its parent, the view beside it folded away but kept. */
  readonly expanded?: boolean;
  /** Expands or folds the pane; with it, Escape folds an expanded pane instead of closing it. */
  readonly onToggleExpand?: (() => void) | undefined;
  /** Shown over the pane while it is expanded, such as the way back to the chat. */
  readonly focusBanner?: ReactNode;
  /** More of the host's own controls in the header, before Close, such as Expand. */
  readonly headerTrail?: ReactNode;
}) {
  const asideRef = useRef<HTMLElement | null>(null);
  // The width the divider was moved to; until then the pane follows `defaultWidthRatio`.
  const [userWidth, setUserWidth] = useState<number | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [dragging, setDragging] = useState(false);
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

  // A hidden column (Settings open over the workspace) measures 0: keep the last real width.
  const hasMeasurement = containerWidth !== null && containerWidth > 0;
  const isCompactLayout = hasMeasurement && containerWidth < minAdjacentWidthPx + minPaneWidthPx;
  const maxSplitWidth = hasMeasurement
    ? Math.max(minPaneWidthPx, containerWidth - minAdjacentWidthPx)
    : maxPaneWidthPx;
  const ratioWidth =
    defaultWidthRatio !== undefined && hasMeasurement
      ? Math.min(Math.round(containerWidth * defaultWidthRatio), Math.max(maxPaneWidthPx, 960))
      : defaultPaneWidthPx;
  const effectiveWidth = clampWidth(userWidth ?? ratioWidth, minPaneWidthPx, maxSplitWidth);
  const isExpanded = expanded && !isCompactLayout;

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isCompactLayout) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragStateRef.current = { startX: event.clientX, startWidth: effectiveWidth };
    setDragging(true);
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag === null) {
      return;
    }
    const delta = drag.startX - event.clientX;
    setUserWidth(clampWidth(drag.startWidth + delta, minPaneWidthPx, maxSplitWidth));
  };

  const handleResizePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current !== null) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      dragStateRef.current = null;
      setDragging(false);
    }
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setUserWidth(clampWidth(effectiveWidth + 24, minPaneWidthPx, maxSplitWidth));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setUserWidth(clampWidth(effectiveWidth - 24, minPaneWidthPx, maxSplitWidth));
    }
  };

  const onClose = actions.onClose;
  // Expanded, Escape goes back to the split view first: a text field, menu,
  // dialog or presentation that takes Escape keeps it.
  const escapeFolds = isExpanded && onToggleExpand !== undefined;
  const escapeCloses = !escapeFolds && (customViewer === undefined || !customViewerHasHeader);
  useEffect(() => {
    if (!escapeCloses && !escapeFolds) {
      return undefined;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (asideRef.current?.closest("[hidden]") !== null) {
        return;
      }
      if (!escapeClosesPreview(event)) {
        return;
      }
      if (escapeFolds) {
        if (!isEditableTarget(event.target)) {
          event.preventDefault();
          onToggleExpand();
        }
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [escapeCloses, escapeFolds, onClose, onToggleExpand]);

  const viewer = resolveRegisteredViewer(
    source.mimeType,
    source.subtitlePath ?? source.displayName,
  );
  const supportsZoom = customViewer === undefined && viewerSupportsZoom(viewer);
  const activeVersionNumber = previewActiveVersionNumber(source);
  const isHistorical = isHistoricalPreview(source);
  const displaySizeBytes =
    source.loaded.status === "ready" ? source.loaded.sizeBytes : source.sizeBytes;

  return (
    <aside
      ref={asideRef}
      aria-label={`Preview of ${source.displayName}`}
      data-preview-layout={isCompactLayout ? "compact" : "split"}
      data-preview-expanded={isExpanded ? "true" : undefined}
      data-preview-motion={dragging ? "still" : "ease"}
      style={
        isCompactLayout
          ? undefined
          : isExpanded
            ? hasMeasurement
              ? { width: `${containerWidth}px` }
              : undefined
            : { width: `${effectiveWidth}px` }
      }
      className={
        isCompactLayout
          ? "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l border-border bg-background"
          : isExpanded
            ? // Not measured (a hidden column): fill the row, with no width to ease from.
              `relative flex min-h-0 min-w-0 flex-col bg-background ${hasMeasurement ? "shrink-0" : "flex-1"}`
            : "relative flex min-h-0 shrink-0 flex-col border-l border-border bg-background"
      }
    >
      {isExpanded && focusBanner !== undefined ? focusBanner : null}
      {!isCompactLayout && !isExpanded ? (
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
        <FilePreviewHeader
          source={source}
          actions={actions}
          busy={busy}
          versions={source.versions ?? []}
          activeVersionNumber={activeVersionNumber}
          isHistorical={isHistorical}
          displaySizeBytes={displaySizeBytes}
          supportsZoom={supportsZoom}
          zoom={zoom}
          onZoomChange={setZoom}
          headerTrail={headerTrail}
        />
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
