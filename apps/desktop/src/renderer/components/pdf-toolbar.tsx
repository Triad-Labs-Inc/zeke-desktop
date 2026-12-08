import { ChevronLeftIcon, ChevronRightIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { fileOriginLine, pdfPageReadout, pdfPageWords } from "../lib/messageFiles.ts";
import { deletedAccountName } from "../lib/messageGroups.ts";
import { maxPdfZoom, minPdfZoom, pdfZoomWords } from "../lib/pdfReader.ts";
import type { PdfReaderRequest } from "../lib/useMessageFiles.ts";
import { ViewerDownload } from "./image-viewer.tsx";
import { Button } from "./ui/button.tsx";
import { DialogDescription, DialogTitle } from "./ui/dialog.tsx";

/** What the reader's bar shows of a PDF that is open; `null` while it is not. */
export interface PdfToolbarOpen {
  /** The page shown, from 1, and how many there are. */
  readonly page: number;
  readonly count: number;
  readonly zoom: number;
  /** Whether the zoom fits the width (Fit width pressed). */
  readonly fitting: boolean;
}

/**
 * The PDF reader's 52-pixel top bar, on the card's colour over a
 * hairline: a PDF pill, the file's name and "<author> in <place> · <when>
 * · Sandboxed local render" under it; once the PDF is open, the page
 * switcher (‹, "2 / 14", ›) and the zoom (−, the zoom, +, Fit width);
 * then Save and ✕.
 */
export function PdfToolbar({
  request,
  now,
  open,
  onPage,
  onZoomBy,
  onFitWidth,
  onClose,
}: {
  request: PdfReaderRequest;
  /** The time "today at 10:12" is said from. */
  now: number;
  open: PdfToolbarOpen | null;
  /** Shows the page (from 1) at the top of the stage. */
  onPage: (page: number) => void;
  onZoomBy: (direction: 1 | -1) => void;
  onFitWidth: () => void;
  onClose: () => void;
}) {
  const { file, place } = request;
  return (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b bg-card pr-4 pl-5">
      <div className="flex min-w-0 flex-1 basis-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 text-[10.5px]/4 font-semibold tracking-wide text-muted-foreground"
        >
          PDF
        </span>
        <div className="flex min-w-0 flex-col">
          <DialogTitle
            title={file.name}
            className="truncate font-sans text-[13px]/[18px] font-semibold"
          >
            {file.name}
          </DialogTitle>
          <DialogDescription className="truncate text-xs/4">
            {`${fileOriginLine({
              authorName: request.authorName ?? deletedAccountName,
              placeName: place.placeName,
              sentAt: request.sentAt,
              now: new Date(now),
            })} · Sandboxed local render`}
          </DialogDescription>
        </div>
      </div>
      {open === null ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <div className="flex items-center gap-0.5" role="group" aria-label="Pages">
            <Button
              variant="ghost"
              size="icon-md"
              aria-label="Previous page"
              aria-keyshortcuts="PageUp"
              focusableWhenDisabled
              disabled={open.page <= 1}
              onClick={() => onPage(open.page - 1)}
            >
              <ChevronLeftIcon aria-hidden="true" />
            </Button>
            <span
              role="status"
              className="min-w-[52px] px-1 text-center text-[13px]/[18px] font-medium whitespace-nowrap tabular-nums"
            >
              <span className="sr-only">{pdfPageWords(open.page, open.count)}</span>
              <span aria-hidden="true">{pdfPageReadout(open.page, open.count)}</span>
            </span>
            <Button
              variant="ghost"
              size="icon-md"
              aria-label="Next page"
              aria-keyshortcuts="PageDown"
              focusableWhenDisabled
              disabled={open.page >= open.count}
              onClick={() => onPage(open.page + 1)}
            >
              <ChevronRightIcon aria-hidden="true" />
            </Button>
          </div>
          <span aria-hidden="true" className="mx-1.5 h-[18px] w-px bg-border" />
          <div className="flex items-center gap-1" role="group" aria-label="Zoom">
            <Button
              variant="ghost"
              size="icon-md"
              aria-label="Zoom out"
              aria-keyshortcuts="Meta+-"
              disabled={open.zoom <= minPdfZoom}
              onClick={() => onZoomBy(-1)}
            >
              <MinusIcon aria-hidden="true" />
            </Button>
            <span className="w-[46px] text-center text-[13px]/[18px] tabular-nums">
              {pdfZoomWords(open.zoom)}
            </span>
            <Button
              variant="ghost"
              size="icon-md"
              aria-label="Zoom in"
              aria-keyshortcuts="Meta+="
              disabled={open.zoom >= maxPdfZoom}
              onClick={() => onZoomBy(1)}
            >
              <PlusIcon aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="md"
              className="text-muted-foreground"
              aria-keyshortcuts="Meta+0"
              aria-pressed={open.fitting}
              onClick={onFitWidth}
            >
              Fit width
            </Button>
          </div>
        </div>
      )}
      <div className="flex min-w-0 flex-1 basis-0 items-center justify-end gap-1">
        <ViewerDownload request={request} file={file} />
        <Button variant="ghost" size="icon-md" aria-label="Close" onClick={onClose}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}
