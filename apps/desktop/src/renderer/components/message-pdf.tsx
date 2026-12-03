import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import { FileTextIcon } from "lucide-react";
import { useId } from "react";
import {
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
  pdfDetail,
  pdfTileFooterHeight,
  pdfTileHeight,
  pdfTileTopHeight,
} from "../lib/messageFiles.ts";
import { useFileState, useMessageFileActions, usePictureTries } from "../lib/useMessageFiles.ts";
import { TileDownload } from "./file-tile.tsx";
import { PlainButton } from "./ui/button.tsx";

/**
 * A message's PDF, as a tile `width` wide (260 alone, 240 sharing a row;
 * narrower in a narrow column) and always {@link pdfTileHeight} high, so
 * a row's estimate counts it exactly, radius 10.
 *
 * Its top, 180 high on the muted grey, shows its first page as the
 * uploader's app drew it at send time (the file's `preview`), full width
 * inside 22 pixels each side and 14 above, cut off at the bottom; with no
 * preview, a file icon on the grey. Its footer holds a 32-pixel icon box,
 * the name (cut short) and "PDF · 3 pages · 412 KB" (no pages part when
 * the uploader's app counted none). The whole tile is one plain button
 * named "Open <name>", described by that line, which opens the window's
 * one PDF reader; Download sits at its top right on hover or focus (and
 * in the message's More menu).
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
      className="group/tile relative max-w-full overflow-hidden rounded-[10px] border bg-background"
    >
      {/* A plain button: a channel of PDFs mounts one per tile. */}
      <PlainButton
        variant="ghost"
        aria-label={`Open ${file.name}`}
        aria-describedby={detailId}
        title={file.name}
        className="absolute inset-0 flex size-full flex-col items-stretch justify-start gap-0 rounded-[10px] p-0 text-left font-normal hover:bg-transparent focus-visible:-outline-offset-2"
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
        </span>
        <span
          style={{ height: pdfTileFooterHeight }}
          className="flex w-full shrink-0 items-center gap-2.5 border-t px-3"
        >
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-foreground [&_svg]:size-4"
          >
            <FileTextIcon />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px]/[18px] font-medium">{file.name}</span>
            <span id={detailId} className="truncate text-xs/4 text-muted-foreground">
              {pdfDetail(file.media?.pages ?? null, file.size)}
            </span>
          </span>
        </span>
      </PlainButton>
      <TileDownload name={file.name} onDownload={() => void actions.download(filePlace)} />
    </div>
  );
}
