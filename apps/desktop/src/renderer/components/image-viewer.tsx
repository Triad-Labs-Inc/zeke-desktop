import { messageFileUrl, previewSourceOf } from "@zeke/shared/messageFileUrls";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  LoaderCircleIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useMemo, useState } from "react";
import { percentOf } from "../lib/fileWords.ts";
import { deletedAccountName } from "../lib/messageGroups.ts";
import { useNow } from "../lib/useNow.ts";
import { useReducedMotion } from "../lib/useReducedMotion.ts";
import {
  fileGoneSentence,
  filePlaceOf,
  isTooLargeToShow,
  largeViewLine,
  mayAnimate,
  shownPictureIndex,
  type MessageFileValues,
  pictureNotLoadedSentence,
  pictureTooLargeSentence,
} from "../lib/messageFiles.ts";
import {
  type LargeViewRequest,
  useFileState,
  useMessageFileActions,
  usePictureTries,
  useUnavailableFiles,
} from "../lib/useMessageFiles.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog.tsx";

/**
 * A message's picture opened large, over the whole window: the window's
 * one large view, which `MessageFilesProvider` mounts while one is open.
 *
 * On the dark theme's surface in both themes: the content carries the
 * `dark` class, so every token inside it takes its dark value. A top bar
 * names the file, with "<author> in <place> · <when> · 2 of 3" under it,
 * and offers Download and a close button; round arrows at the left and
 * right, and the Left and Right arrow keys, move through the pictures of
 * that one message (from the last back to the first). Escape, the close
 * button or a press anywhere but the picture and the buttons closes it,
 * and the focus goes back to the picture pressed (`opener`).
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
 * (`isTooLargeToShow`) shows its preview only, and says to download it.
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
  const [closing, setClosing] = useState(false);
  // "today at 10:12" stays true while the view is open past midnight.
  const now = useNow(60_000);
  const [asked, setAsked] = useState(() =>
    Math.min(Math.max(request.index, 0), request.images.length - 1),
  );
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
  // From the picture shown, to the next one still available that way.
  const move = (step: number) => {
    for (let next = 1; next < count; next += 1) {
      const candidate = (index + step * next + count * next) % count;
      if (!unavailable[candidate]) {
        setAsked(candidate);
        return;
      }
    }
  };
  const close = () => setClosing(true);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (count < 2 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      move(event.key === "ArrowLeft" ? -1 : 1);
    }
  };
  // A press anywhere but the picture and the buttons is a press outside the picture.
  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest("img, button") === null) {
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
        className="dark inset-title-bar:pt-(--title-bar-height) outline-none"
        onKeyDown={onKeyDown}
        onClick={onClick}
      >
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 pr-4 pl-5">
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
                index,
                count,
                now: new Date(now),
              })}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <ViewerDownload request={request} file={file} />
            <Button variant="ghost" size="icon-md" aria-label="Close" onClick={close}>
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 items-center justify-between gap-4 px-5 pb-7">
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
          <LargePicture key={file.id} request={request} file={file} />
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
      </DialogContent>
    </Dialog>
  );
}

/**
 * The top bar's Download, for the picture shown: it saves the file to the
 * Downloads folder and shows it in Finder. While it is on its way it says
 * how far; once done, Show in Finder sits beside it; once it failed, it
 * says so and the button tries again. Nothing for a file no longer
 * available.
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
      <Button variant="secondary" size="md" disabled>
        <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
        Downloading… {percentOf(download.received, download.size)}%
      </Button>
    );
  }
  return (
    <>
      {download?.status === "failed" ? (
        <p role="status" className="pr-1 text-xs/4 text-destructive">
          Download failed.
        </p>
      ) : null}
      {download?.status === "done" ? (
        <Button
          variant="ghost"
          size="md"
          onClick={() => actions.showInFinder(request.place.accountId, file.id)}
        >
          Show in Finder
        </Button>
      ) : null}
      <Button
        variant="secondary"
        size="md"
        onClick={() => actions.download(filePlaceOf(request.place, request.messageId, file.id))}
      >
        <DownloadIcon aria-hidden="true" />
        {download?.status === "failed" ? "Try again" : "Download"}
      </Button>
    </>
  );
}

/**
 * The whole picture, as large as the stage lets it be, its shape kept.
 * Until it loads, its preview scaled up (or a spinner); a failed load,
 * "This picture could not be loaded." with Try again, which asks again
 * with a new `?attempt=`; a file no longer available, the gone sentence;
 * one too large to load whole, its preview (only a kept preview, never the
 * whole picture standing in for one) and the sentence that says so: by the
 * size the uploader said (`isTooLargeToShow`), or once the main process
 * refused it for what its own header says (`wholeRefused`), whatever its
 * `<img>` said meanwhile.
 */
function LargePicture({ request, file }: { request: LargeViewRequest; file: MessageFileValues }) {
  const state = useFileState(request.place.accountId, file.id);
  const actions = useMessageFileActions();
  const tries = usePictureTries(state.attempt);
  const [loaded, setLoaded] = useState(false);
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
    // Its preview at most, never the whole picture; the top bar's Download saves it.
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
        <Button variant="secondary" size="md" onClick={() => setPlaying(true)}>
          <PlayIcon aria-hidden="true" />
          Play
        </Button>
      </div>
    );
  }
  if (tries.failed) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3">
        <p role="alert" className="text-muted-foreground">
          {pictureNotLoadedSentence}
        </p>
        <Button
          variant="secondary"
          size="md"
          onClick={() => {
            tries.tryAgain();
            return actions.retry(request.place.accountId, file.id);
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  const address = tries.addressOf(messageFileUrl(place, "image"));
  return (
    <div className="relative flex size-full min-h-0 min-w-0 flex-1 items-center justify-center">
      {/* Only a real preview stands in while it loads: for an image with
          none, the tile's address serves the whole image, and loading it
          here too would stream the same picture twice. */}
      {loaded ? null : preview !== "preview" ? (
        <LoaderCircleIcon
          role="status"
          aria-label="Loading the picture"
          className="absolute size-6 animate-spin text-muted-foreground"
        />
      ) : (
        <img
          src={messageFileUrl(place, "preview")}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute inset-0 size-full rounded-md object-contain"
        />
      )}
      <img
        src={address}
        alt={file.name}
        decoding="async"
        draggable={false}
        onLoad={() => setLoaded(true)}
        onError={() => {
          setLoaded(false);
          tries.loadFailed();
        }}
        className={
          loaded
            ? "max-h-full max-w-full rounded-md object-contain"
            : "absolute max-h-full max-w-full opacity-0"
        }
      />
    </div>
  );
}
