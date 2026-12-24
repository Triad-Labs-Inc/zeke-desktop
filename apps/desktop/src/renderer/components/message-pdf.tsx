import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import { FileTextIcon } from "lucide-react";
import { useId } from "react";
import { pdfTileFooterHeight, pdfTileHeight, pdfTileTopHeight } from "../lib/messageFileLayout.ts";
import {
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
  pdfDetail,
} from "../lib/messageFiles.ts";
import { useFileState, useMessageFileActions, usePictureTries } from "../lib/useMessageFiles.ts";
import { TileDownload } from "./file-tile.tsx";
import { PlainButton } from "./ui/button.tsx";

/**
 * A message's PDF, as a tile `width` wide (260 alone, 240 sharing a row;
 * narrower in a narrow column) and always {@link pdfTileHeight} high,
 * radius 10, a 1px hairline border on the card colour.
 *
 * Its top, 180 high on the muted grey, shows its first page as the
 * uploader's app drew it at send time (the file's `preview`), full width
 * inside 22 pixels each side and 14 above, cut off at the bottom; with no
 * preview, a file icon on the grey. A small "PDF" pill sits at its top
 * left. Its footer holds the name (cut short), "PDF · 3 pages · 412 KB"
 * (no pages part when the uploader's app counted none) and an "Open
 * reader" pill at its right, a cue only. The whole tile is one plain
 * button named "Open <name>", described by that line, which opens the
 * window's one PDF reader (no button inside it); Download sits at its top
 * right on hover or focus, beside the button, never in it (and in the
 * message's More menu).
 *
 * Nothing of the PDF itself loads here: the reader asks for its bytes when
 * it opens. A file the server no longer has, or one the reader could not
 * open, is a card instead ({@link ReadablePdf} in `message-files.tsx`).
 */
export function MessagePdf({
  place,
  messageId,
  file,
  width,
  authorName,
  sentAt,
}: {
  place: MessagePlace;
  messageId: string;
  file: MessageFileValues;
  width: number;
  /** For the reader's line; `null` for an account that no longer exists. */
  authorName: string | null;
  sentAt: string;
}) {
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const pageTries = usePictureTries(state.attempt);
  const detailId = useId();
  const filePlace = filePlaceOf(place, messageId, file.id);
  const pageUrl =
    file.hasPreview && !pageTries.failed && !state.tileRefused
      ? pageTries.addressOf(messageFileUrl(filePlace, "preview"))
      : null;
  return (
    <div
      data-pdf-tile=""
      style={{ width, height: pdfTileHeight }}
      className="group/tile relative max-w-full overflow-hidden rounded-[10px] border border-border bg-card"
    >
      {/* A plain button: a channel of PDFs mounts one per tile. */}
      <PlainButton
        variant="ghost"
        size="inline"
        aria-label={`Open ${file.name}`}
        aria-describedby={detailId}
        title={file.name}
        className="group/open absolute inset-0 flex size-full flex-col items-stretch justify-start gap-0 rounded-[9px] text-left font-normal hover:bg-transparent focus-visible:-outline-offset-2"
        onClick={(event) =>
          actions.openPdf({
            place,
            messageId,
            file,
            authorName,
            sentAt,
            opener: event.currentTarget,
          })
        }
      >
        <span
          aria-hidden="true"
          style={{ height: pdfTileTopHeight }}
          className="relative block w-full shrink-0 overflow-hidden bg-muted px-[22px] pt-[14px]"
        >
          {pageUrl !== null ? (
            <img
              src={pageUrl}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={pageTries.loadFailed}
              className="block w-full rounded-t-[3px] bg-white shadow-sm"
            />
          ) : (
            <FileTextIcon className="absolute top-1/2 left-1/2 size-8! -translate-1/2 text-muted-foreground" />
          )}
          <span
            data-pdf-badge=""
            className="absolute top-2 left-2 rounded-[5px] border border-border bg-card px-1.5 py-px text-[10px]/4 font-semibold tracking-wide text-foreground"
          >
            PDF
          </span>
        </span>
        <span
          style={{ height: pdfTileFooterHeight }}
          className="flex w-full shrink-0 items-center gap-2 border-t border-border px-3"
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[13px]/[18px] font-medium">{file.name}</span>
            <span id={detailId} className="truncate text-xs/4 text-muted-foreground">
              {pdfDetail(file.media?.pages ?? null, file.size)}
            </span>
          </span>
          <span
            aria-hidden="true"
            data-pdf-open-cue=""
            className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px]/4 font-medium text-foreground group-hover/open:bg-secondary group-focus-visible/open:bg-secondary"
          >
            Open reader
          </span>
        </span>
      </PlainButton>
      <TileDownload name={file.name} onDownload={() => void actions.download(filePlace)} />
    </div>
  );
}
