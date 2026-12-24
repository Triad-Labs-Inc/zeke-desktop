import { messageFileUrl, previewSourceOf } from "@zeke/shared/messageFileUrls";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  ImageIcon,
  LoaderCircleIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useMemo, useState } from "react";
import { percentOf } from "../lib/fileWords.ts";
import { deletedAccountName } from "../lib/messageGroups.ts";
import { steppedPdfZoom } from "../lib/pdfReader.ts";
import { useNow } from "../lib/useNow.ts";
import { useReducedMotion } from "../lib/useReducedMotion.ts";
import { cn } from "../lib/utils.ts";
import {
  fileGoneSentence,
  filePlaceOf,
  isTooLargeToShow,
  largeViewCountWords,
  largeViewLine,
  mayAnimate,
  shownPictureIndex,
  type MessageFileValues,
  pictureTooLargeSentence,
  tileSourceOf,
} from "../lib/messageFiles.ts";
import {
  type LargeViewRequest,
  useFileState,
  useMessageFileActions,
  usePictureTries,
  useUnavailableFiles,
} from "../lib/useMessageFiles.ts";
import {
  CopyImageButton,
  FittedPicture,
  isPressOutsidePicture,
  PictureNotLoaded,
  PictureSpinner,
  ZoomGroup,
  zoomShortcutOf,
} from "./lightbox-parts.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog.tsx";

/**
 * A message's picture opened large, over the whole window: the window's
 * one large view, which `MessageFilesProvider` mounts while one is open.
 *
 * A charcoal theater in both themes (`bg-reader-stage`): the content
 * carries the `dark` class, so every token inside it takes its dark value.
 * A top bar, under a hairline, shows the author's avatar and names the
 * file, with "<author> in <place> · <when> · 1920 × 1080 · 412 KB" under
 * it; then −, the zoom and +; then Copy image, Save and a close button.
 * Round arrows at the left and right, the Left and Right arrow keys, and
 * a filmstrip of the message's pictures under the stage ("2 of 4 images
 * in message") move through the pictures of that one message (from the
 * last back to the first). Escape, the close button or a press anywhere
 * but the picture, the buttons and the bars (`data-lightbox-chrome`)
 * closes it, and the focus goes back to the picture pressed (`opener`).
 *
 * 100% is the picture fitted to the stage; − and +, and ⌘− and ⌘+ (taken
 * before the app's menu, which would zoom the whole window), step the
 * zoom, ⌘0 fits it again, and a zoomed picture scrolls. Each picture
 * opens at 100%. Zoom and Copy image wait for the whole picture to load.
 *
 * It closes by itself once its message is no longer on screen (`gone`,
 * from the provider: deleted, another channel, its thread closed, its
 * account gone), so its arrows never ask for files that are not there. A
 * picture whose file is no longer available is skipped: the view shows the
 * next one (`shownPictureIndex`), and closes when none is left.
 *
 * The whole picture (`image`) streams from the server through the main
 * process; while it loads, its preview shows scaled up (a spinner for one
 * with none: never the tile's address, which would stream the whole image
 * a second time), and a failed load says so with Try again. A file the server
 * no longer has says so and loads nothing. One too large to load whole
 * (`isTooLargeToShow`) shows its preview only, and says to save it.
 * With reduced motion on, an animated picture (a GIF) opens on its
 * preview, a still, with Play, which loads the moving picture.
 */
export function ImageViewer({
  request,
  gone,
  onClose,
}: {
  request: LargeViewRequest;
  /** Its message is no longer on screen: it closes. */
  gone: boolean;
  /** Once it has closed: the provider unmounts it. */
  onClose: () => void;
}) {
  const actions = useMessageFileActions();
  const [closing, setClosing] = useState(false);
  // "today at 10:12" stays true while the view is open past midnight.
  const now = useNow(60_000);
  const [asked, setAsked] = useState(() =>
    Math.min(Math.max(request.index, 0), request.images.length - 1),
  );
  // The whole picture once it loaded, and the zoom chosen on it: another
  // picture counts for neither, so each opens at 100%.
  const [shown, setShown] = useState<{ fileId: string; image: HTMLImageElement } | null>(null);
  const [zoomed, setZoomed] = useState<{ fileId: string; zoom: number } | null>(null);
  const fileIds = useMemo(() => request.images.map((image) => image.id), [request.images]);
  const unavailable = useUnavailableFiles(request.place.accountId, fileIds);
  const available = shownPictureIndex(asked, unavailable);
  const count = request.images.length;
  // With none left, the one asked for stays drawn while the view closes.
  const index = available ?? asked;
  const file = request.images[index];
  if (file === undefined) {
    return null;
  }
  const open = !closing && !gone && available !== null;
  const image = shown?.fileId === file.id && !unavailable[index] ? shown.image : null;
  const zoom = image !== null && zoomed?.fileId === file.id ? zoomed.zoom : 1;
  // Another picture loads afresh, at 100%.
  const show = (at: number) => {
    if (at !== index) {
      setAsked(at);
      setShown(null);
      setZoomed(null);
    }
  };
  // From the picture shown, to the next one still available that way.
  const move = (step: number) => {
    for (let next = 1; next < count; next += 1) {
      const candidate = (index + step * next + count * next) % count;
      if (!unavailable[candidate]) {
        show(candidate);
        return;
      }
    }
  };
  const close = () => setClosing(true);
  const zoomBy = (direction: 1 | -1) => {
    if (image !== null) {
      setZoomed({ fileId: file.id, zoom: steppedPdfZoom(zoom, direction) });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const shortcut = zoomShortcutOf(event);
    if (shortcut !== undefined) {
      if (shortcut !== null) {
        event.preventDefault();
        if (shortcut === 0) {
          setZoomed(null);
        } else {
          zoomBy(shortcut);
        }
      }
      return;
    }
    if (count < 2 || event.altKey || event.shiftKey) {
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      move(event.key === "ArrowLeft" ? -1 : 1);
    }
  };
  // A press anywhere but the picture, the buttons and the bars is a press outside the picture.
  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (isPressOutsidePicture(event)) {
      close();
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          close();
        }
      }}
      onOpenChangeComplete={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <DialogContent
        layout="window"
        initialFocus="content"
        finalFocus={() =>
          request.opener !== null && request.opener.isConnected ? request.opener : null
        }
        // Under macOS's lights, the strip at the top stays clear (`inset-title-bar`).
        // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
        className="ph-no-capture dark bg-reader-stage inset-title-bar:pt-(--title-bar-height) outline-none"
        onKeyDown={onKeyDown}
        onClick={onClick}
      >
        <header
          data-lightbox-chrome=""
          className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b pr-4 pl-5"
        >
          <div className="flex min-w-0 flex-1 basis-0 items-center gap-2.5">
            <InitialAvatar userId={request.authorId} name={request.authorName} size="sm" />
            <div className="flex min-w-0 flex-col">
              <DialogTitle
                title={file.name}
                className="truncate font-sans text-[13px]/[18px] font-semibold"
              >
                {file.name}
              </DialogTitle>
              <DialogDescription className="truncate text-xs/4">
                {largeViewLine({
                  authorName: request.authorName ?? deletedAccountName,
                  placeName: request.place.placeName,
                  sentAt: request.sentAt,
                  now: new Date(now),
                  file,
                })}
              </DialogDescription>
            </div>
          </div>
          <ZoomGroup zoom={zoom} ready={image !== null} onZoom={zoomBy} />
          <div className="flex min-w-0 flex-1 basis-0 items-center justify-end gap-1">
            {/* Keyed by the file, so what a copy said goes with its picture. */}
            <CopyImageButton key={file.id} image={image} copyImageAt={actions.copyImageAt} />
            <ViewerDownload request={request} file={file} />
            <Button variant="ghost" size="icon" aria-label="Close" onClick={close}>
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </header>
        <div
          data-lightbox-stage=""
          className="flex min-h-0 flex-1 items-center justify-between gap-4 px-5 py-5"
        >
          {count > 1 ? (
            <Button
              variant="secondary"
              size="icon-round"
              aria-label="Previous picture"
              aria-keyshortcuts="ArrowLeft"
              onClick={() => move(-1)}
            >
              <ChevronLeftIcon aria-hidden="true" />
            </Button>
          ) : null}
          {/* Keyed by the file, so each picture starts loading afresh. */}
          <LargePicture
            key={file.id}
            request={request}
            file={file}
            zoom={zoom}
            onShown={(loaded) =>
              setShown(loaded === null ? null : { fileId: file.id, image: loaded })
            }
          />
          {count > 1 ? (
            <Button
              variant="secondary"
              size="icon-round"
              aria-label="Next picture"
              aria-keyshortcuts="ArrowRight"
              onClick={() => move(1)}
            >
              <ChevronRightIcon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
        {count > 1 ? (
          <footer
            data-lightbox-chrome=""
            className="flex shrink-0 flex-col items-center gap-2 border-t px-5 pt-3 pb-4"
          >
            <p className="text-xs/4 text-muted-foreground tabular-nums">
              {largeViewCountWords(index, count)}
            </p>
            <ul
              aria-label="Images in message"
              className="flex max-w-full gap-2 overflow-x-auto p-1"
            >
              {request.images.map((each, at) => (
                <li key={each.id} className="shrink-0">
                  <Thumbnail
                    request={request}
                    file={each}
                    current={at === index}
                    unavailable={unavailable[at] ?? false}
                    onShow={() => show(at)}
                  />
                </li>
              ))}
            </ul>
          </footer>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * One picture of the message in the filmstrip: its tile's picture (as its
 * tile in the list shows it, a placeholder where that shows none), a
 * button that shows it large, ringed while it is the one shown. One no
 * longer available is dimmed and does nothing.
 */
function Thumbnail({
  request,
  file,
  current,
  unavailable,
  onShow,
}: {
  request: LargeViewRequest;
  file: MessageFileValues;
  current: boolean;
  unavailable: boolean;
  onShow: () => void;
}) {
  const state = useFileState(request.place.accountId, file.id);
  const tries = usePictureTries(state.attempt);
  const reduced = useReducedMotion();
  const source = unavailable || state.tileRefused ? "none" : tileSourceOf(file, reduced);
  return (
    <PlainButton
      variant="ghost"
      size="inline"
      aria-label={`Show ${file.name}`}
      aria-current={current ? "true" : undefined}
      title={file.name}
      disabled={unavailable}
      className={cn(
        "size-14 overflow-hidden rounded-md border border-border bg-secondary hover:bg-secondary",
        current
          ? "border-foreground ring-1 ring-foreground"
          : unavailable
            ? "opacity-40"
            : "opacity-70 hover:opacity-100",
      )}
      onClick={onShow}
    >
      {source === "none" || tries.failed ? (
        <ImageIcon aria-hidden="true" className="text-muted-foreground" />
      ) : (
        <img
          // The tile's address, as `MessageImage` loads it, retrying with `?attempt=`.
          src={tries.addressOf(
            messageFileUrl(filePlaceOf(request.place, request.messageId, file.id), "preview"),
          )}
          alt=""
          draggable={false}
          onError={tries.loadFailed}
          className="size-full object-cover"
        />
      )}
    </PlainButton>
  );
}

/**
 * The top bar's Save, for the file shown: it saves the file to the
 * Downloads folder (with the quarantine mark, as every download) and
 * shows it in Finder. While it is on its way it says how far; once done,
 * Show in Finder sits beside it; once it failed, it says so and the
 * button tries again. Nothing for a file no longer available.
 */
export function ViewerDownload({
  request,
  file,
}: {
  request: Pick<LargeViewRequest, "place" | "messageId">;
  file: MessageFileValues;
}) {
  const actions = useMessageFileActions();
  const state = useFileState(request.place.accountId, file.id);
  const download = state.download;
  if (state.unavailable || download?.status === "gone") {
    return null;
  }
  if (download?.status === "downloading") {
    return (
      <Button variant="secondary" size="sm" disabled>
        <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
        Saving… {percentOf(download.received, download.size)}%
      </Button>
    );
  }
  return (
    <>
      {download?.status === "failed" ? (
        <p role="status" className="pr-1 text-xs/4 text-destructive">
          Save failed.
        </p>
      ) : null}
      {download?.status === "done" ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => actions.showInFinder(request.place.accountId, file.id)}
        >
          Show in Finder
        </Button>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => actions.download(filePlaceOf(request.place, request.messageId, file.id))}
      >
        <DownloadIcon aria-hidden="true" />
        {download?.status === "failed" ? "Try again" : "Save"}
      </Button>
    </>
  );
}

/**
 * The whole picture, fitted to the stage at `zoom` (`FittedPicture`);
 * `onShown` hears its `<img>` once it loaded, and `null` once a load
 * failed. Until it loads, its preview scaled up (or a spinner); a failed load,
 * "This picture could not be loaded." with Try again, which asks again
 * with a new `?attempt=`; a file no longer available, the gone sentence;
 * one too large to load whole, its preview (only a kept preview, never the
 * whole picture standing in for one) and the sentence that says so: by the
 * size the uploader said (`isTooLargeToShow`), or once the main process
 * refused it for what its own header says (`wholeRefused`), whatever its
 * `<img>` said meanwhile.
 */
function LargePicture({
  request,
  file,
  zoom,
  onShown,
}: {
  request: LargeViewRequest;
  file: MessageFileValues;
  zoom: number;
  onShown: (image: HTMLImageElement | null) => void;
}) {
  const state = useFileState(request.place.accountId, file.id);
  const actions = useMessageFileActions();
  const tries = usePictureTries(state.attempt);
  // With reduced motion, an animated picture opens still, until Play.
  const reduced = useReducedMotion();
  const [playing, setPlaying] = useState(false);

  const place = filePlaceOf(request.place, request.messageId, file.id);
  if (state.unavailable) {
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center">
        <p className="text-muted-foreground">{fileGoneSentence}</p>
      </div>
    );
  }
  // A preview the main process refused shows nowhere.
  const preview = state.tileRefused ? "none" : previewSourceOf(file);
  if (isTooLargeToShow(file) || state.wholeRefused) {
    // Its preview at most, never the whole picture; the top bar's Save saves it.
    return (
      <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3">
        {preview === "preview" ? (
          <img
            src={messageFileUrl(place, preview)}
            alt={file.name}
            draggable={false}
            className="min-h-0 max-w-full flex-1 rounded-md object-contain"
          />
        ) : null}
        <p role="status" className="text-muted-foreground">
          {pictureTooLargeSentence}
        </p>
      </div>
    );
  }
  if (reduced && mayAnimate(file) && !playing) {
    // Its preview, a still (or nothing for one with none), and Play,
    // which loads the moving picture.
    return (
      <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3">
        {preview === "preview" ? (
          <img
            src={messageFileUrl(place, "preview")}
            alt={file.name}
            draggable={false}
            className="min-h-0 max-w-full flex-1 rounded-md object-contain"
          />
        ) : null}
        <Button variant="secondary" size="sm" onClick={() => setPlaying(true)}>
          <PlayIcon aria-hidden="true" />
          Play
        </Button>
      </div>
    );
  }
  if (tries.failed) {
    return (
      <PictureNotLoaded
        onTryAgain={() => {
          tries.tryAgain();
          void actions.retry(request.place.accountId, file.id);
        }}
      />
    );
  }
  return (
    <FittedPicture
      src={tries.addressOf(messageFileUrl(place, "image"))}
      alt={file.name}
      zoom={zoom}
      size={file}
      placeholder={
        // Only a real preview stands in while it loads: for an image with
        // none, the tile's address serves the whole image, and loading it
        // here too would stream the same picture twice.
        preview !== "preview" ? (
          <PictureSpinner />
        ) : (
          <img
            src={messageFileUrl(place, "preview")}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="pointer-events-none absolute inset-0 size-full rounded-md object-contain"
          />
        )
      }
      onShown={onShown}
      onFailed={() => {
        onShown(null);
        tries.loadFailed();
      }}
    />
  );
}
