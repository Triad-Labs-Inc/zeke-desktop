import { formatFileSize } from "@zeke/shared/fileSizes";
import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import { ImageIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { imageCaptionHeight, imageCardBorder } from "../lib/messageFileLayout.ts";
import {
  fileGoneSentence,
  filePlaceOf,
  type MessageFileValues,
  type MessagePlace,
  tileNotLoadedSentence,
  tileSourceOf,
} from "../lib/messageFiles.ts";
import { useFileState, useMessageFileActions, usePictureTries } from "../lib/useMessageFiles.ts";
import { useReducedMotion } from "../lib/useReducedMotion.ts";
import { Button, PlainButton } from "./ui/button.tsx";

/**
 * One picture of a message, as a card with a 1px hairline border: its
 * frame in `box` (reserved before it loads, so the row never jumps), and
 * under it a footer of its name and size ("shell-light.png · 248 KB"), the
 * name cut short and whole in its tooltip. The card is the same height in
 * every state below, so a picture that turns gone or fails never moves
 * the row.
 *
 * A tile keeps its frame and crops the picture to it; a message's only
 * picture (`scales`) keeps the frame's shape, its picture's own, and
 * scales down whole when the column is narrower (the thread panel, a
 * narrow window: `aspect-ratio` with `max-width`), so it is never cropped
 * at the sides. The frame is a button named "Open <name>" that opens the
 * large view at it. Its picture is an `<img>` of the main process's
 * `zeke-file:` address (`previewSourceOf` says which bytes), or for one
 * with no picture small enough to show, a placeholder. A file the server
 * no longer has says so and loads nothing; a picture that waits for the
 * connection, or failed to load, says {@link tileNotLoadedSentence} with
 * Try again, and loads again by itself when the view's `attempt` grows.
 * One the main process refused for its own header (`tileRefused`) is a
 * placeholder, whatever its `<img>` said, and asks nothing again. With
 * reduced motion on, an animated picture (a GIF) shows only its preview,
 * a still, never the whole picture: a placeholder when it has none.
 */
export function MessageImage({
  place,
  messageId,
  images,
  index,
  authorId,
  authorName,
  sentAt,
  box,
  scales = false,
}: {
  place: MessagePlace;
  messageId: string;
  images: ReadonlyArray<MessageFileValues>;
  index: number;
  authorId: string | null;
  authorName: string | null;
  sentAt: string;
  box: { readonly width: number; readonly height: number };
  /** A message's only picture: scales down whole in a narrower column. */
  scales?: boolean;
}) {
  const file = images[index]!;
  const state = useFileState(place.accountId, file.id);
  const actions = useMessageFileActions();
  const tries = usePictureTries(state.attempt);
  // With reduced motion, an animated picture shows only its still preview.
  const reduced = useReducedMotion();
  // `max-w-full` on each: a tile's frame is fixed, the only picture's
  // height follows its width.
  const size: CSSProperties = scales
    ? { width: box.width, aspectRatio: `${box.width} / ${box.height}` }
    : { width: box.width, height: box.height };

  if (state.unavailable) {
    return (
      <ImageCard file={file} width={box.width}>
        <div
          style={size}
          className="flex max-w-full items-center justify-center bg-secondary px-3 text-center text-xs text-muted-foreground"
        >
          {fileGoneSentence}
        </div>
      </ImageCard>
    );
  }
  if ((state.waiting || tries.failed) && !state.tileRefused) {
    return (
      <ImageCard file={file} width={box.width}>
        <div
          style={size}
          className="flex max-w-full flex-col items-center justify-center gap-0.5 bg-secondary px-3 text-center text-xs text-muted-foreground"
        >
          <span>{tileNotLoadedSentence}</span>
          <Button
            variant="inline"
            size="inline"
            className="text-xs font-medium text-foreground underline decoration-1"
            aria-label={`Try again: ${file.name}`}
            onClick={() => {
              tries.tryAgain();
              return actions.retry(place.accountId, file.id);
            }}
          >
            Try again
          </Button>
        </div>
      </ImageCard>
    );
  }
  const source = state.tileRefused ? "none" : tileSourceOf(file, reduced);
  return (
    <ImageCard file={file} width={box.width}>
      {/* A plain button: a channel of pictures mounts one per tile. */}
      <PlainButton
        variant="ghost"
        // No height of its own, which would win over a lone picture's ratio.
        size="inline"
        aria-label={`Open ${file.name}`}
        title={file.name}
        style={size}
        className="max-w-full overflow-hidden rounded-t-[calc(var(--radius-lg)-1px)] rounded-b-none bg-secondary hover:bg-secondary focus-visible:-outline-offset-2"
        onClick={(event) =>
          actions.openLarge({
            place,
            messageId,
            images,
            index,
            authorId,
            authorName,
            sentAt,
            opener: event.currentTarget,
          })
        }
      >
        {source === "none" ? (
          <ImageIcon aria-hidden="true" className="text-muted-foreground" />
        ) : (
          <img
            // The tile's address, whichever bytes it shows (`source`): the
            // main process serves a whole image there only within a tile's
            // bounds, never the large view's.
            src={tries.addressOf(messageFileUrl(filePlaceOf(place, messageId, file.id), "preview"))}
            alt={file.name}
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={tries.loadFailed}
            className="size-full object-cover"
          />
        )}
      </PlainButton>
    </ImageCard>
  );
}

/**
 * A picture's card: its frame (`children`, `width` wide) in a 1px hairline
 * border on the card colour, radius 8, with its name and size in a footer
 * {@link imageCaptionHeight} high below it. The name is cut short before
 * the size is; the footer's tooltip holds both whole.
 */
function ImageCard({
  file,
  width,
  children,
}: {
  file: MessageFileValues;
  width: number;
  children: ReactNode;
}) {
  const size = formatFileSize(file.size);
  return (
    <figure
      data-image-card=""
      style={{ width: width + imageCardBorder }}
      className="m-0 flex max-w-full flex-col overflow-hidden rounded-lg border border-border bg-card"
    >
      {children}
      <figcaption
        style={{ height: imageCaptionHeight }}
        title={`${file.name} · ${size}`}
        className="flex min-w-0 shrink-0 items-center gap-1 border-t border-border px-2 text-xs text-muted-foreground"
      >
        <span className="min-w-0 truncate">{file.name}</span>
        <span aria-hidden="true" className="shrink-0">
          ·
        </span>
        <span className="shrink-0 tabular-nums">{size}</span>
      </figcaption>
    </figure>
  );
}
