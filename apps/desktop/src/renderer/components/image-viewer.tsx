import { messageFileUrl, previewSourceOf } from "@zeke/shared/messageFileUrls";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ImageIcon,
  LoaderCircleIcon,
  MinusIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type SyntheticEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { copyImageOnScreen } from "../lib/clipboard.ts";
import { percentOf } from "../lib/fileWords.ts";
import { deletedAccountName } from "../lib/messageGroups.ts";
import { maxPdfZoom, minPdfZoom, pdfZoomWords, steppedPdfZoom } from "../lib/pdfReader.ts";
import { useCopyFeedback } from "../lib/useCopyFeedback.ts";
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
  pictureNotLoadedSentence,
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
    if (
      event.target instanceof Element &&
      event.target.closest("img, button, [data-lightbox-chrome]") === null
    ) {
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
        className="dark bg-reader-stage inset-title-bar:pt-(--title-bar-height) outline-none"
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
            <CopyImageButton key={file.id} image={image} />
            <ViewerDownload request={request} file={file} />
            <Button variant="ghost" size="icon-md" aria-label="Close" onClick={close}>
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
 * The zoom a key asks for in a large view: −1 or +1 for ⌘− and ⌘+ (taken
 * before the app's menu, which would zoom the whole window), 0 for ⌘0
 * (fitted again), `null` for another key with ⌘, `undefined` without it.
 */
const zoomShortcutOf = (event: KeyboardEvent<HTMLElement>): -1 | 0 | 1 | null | undefined => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) {
    return undefined;
  }
  if (event.key === "-" || event.key === "_") return -1;
  if (event.key === "=" || event.key === "+") return 1;
  if (event.key === "0") return 0;
  return null;
};

/** A large view's −, the zoom and +, which wait for the whole picture (`ready`). */
function ZoomGroup({
  zoom,
  ready,
  onZoom,
}: {
  zoom: number;
  ready: boolean;
  onZoom: (direction: 1 | -1) => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Zoom">
      <Button
        variant="ghost"
        size="icon-md"
        aria-label="Zoom out"
        aria-keyshortcuts="Meta+-"
        focusableWhenDisabled
        disabled={!ready || zoom <= minPdfZoom}
        onClick={() => onZoom(-1)}
      >
        <MinusIcon aria-hidden="true" />
      </Button>
      <span className="w-[46px] text-center text-[13px]/[18px] tabular-nums">
        {pdfZoomWords(zoom)}
      </span>
      <Button
        variant="ghost"
        size="icon-md"
        aria-label="Zoom in"
        aria-keyshortcuts="Meta+="
        focusableWhenDisabled
        disabled={!ready || zoom >= maxPdfZoom}
        onClick={() => onZoom(1)}
      >
        <PlusIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

/** What a failed Copy image says to the log: a fixed sentence, never the file. */
const copyFailedLog = "Could not copy a picture opened large";

/**
 * The top bar's Copy image, for the whole picture shown (`image`, `null`
 * until it loaded): "Copied" for a moment once done, and "Couldn't copy
 * the image." beside it once it failed, until the next try.
 */
function CopyImageButton({ image }: { image: HTMLImageElement | null }) {
  const actions = useMessageFileActions();
  const { result, copyWith } = useCopyFeedback(copyFailedLog, { reportFailure: true });
  return (
    <>
      <span
        role="status"
        className={result === "failed" ? "pr-1 text-xs/4 text-destructive" : "sr-only"}
      >
        {result === "failed"
          ? "Couldn't copy the image."
          : result === "copied"
            ? "Image copied."
            : ""}
      </span>
      <Button
        variant="secondary"
        size="md"
        focusableWhenDisabled
        disabled={image === null}
        onClick={() =>
          image === null
            ? undefined
            : copyWith(() => copyImageOnScreen(image, actions.copyImageAt, copyFailedLog))
        }
      >
        {result === "copied" ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
        {result === "copied" ? "Copied" : "Copy image"}
      </Button>
    </>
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
      aria-label={`Show ${file.name}`}
      aria-current={current ? "true" : undefined}
      title={file.name}
      disabled={unavailable}
      className={cn(
        "size-14 overflow-hidden rounded-md border border-border bg-secondary p-0 hover:bg-secondary",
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
      <Button variant="secondary" size="md" disabled>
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
        {download?.status === "failed" ? "Try again" : "Save"}
      </Button>
    </>
  );
}

/**
 * The whole picture, as large as the stage lets it be, its shape kept, at
 * `zoom` of that (scrolling once larger than the stage); `onShown` hears
 * its `<img>` once it loaded, and `null` once a load failed. Until it
 * loads, its preview scaled up (or a spinner); a failed load,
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
  // The picture's own size once it loaded; `null` until then.
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  // With reduced motion, an animated picture opens still, until Play.
  const reduced = useReducedMotion();
  const [playing, setPlaying] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const zoomed = natural !== null && zoom !== 1;

  // Only a zoomed picture needs the stage's size: 100% is fitted by CSS alone.
  useLayoutEffect(() => {
    const element = holder.current;
    if (!zoomed || element === null) {
      return undefined;
    }
    const measure = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [zoomed]);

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
  const onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const image = event.currentTarget;
    setNatural({
      width: image.naturalWidth || file.width || 1,
      height: image.naturalHeight || file.height || 1,
    });
    onShown(image);
  };
  // Fitted to the stage (never past its own size), then zoomed; a stage
  // not laid out counts as large enough.
  const fit =
    natural !== null && stage.width > 0 && stage.height > 0
      ? Math.min(1, stage.width / natural.width, stage.height / natural.height)
      : 1;
  const size =
    zoomed && natural !== null
      ? { width: natural.width * fit * zoom, height: natural.height * fit * zoom }
      : undefined;
  return (
    <div
      ref={holder}
      className={cn(
        "relative flex size-full min-h-0 min-w-0 flex-1 items-center justify-center",
        // `m-auto` on the picture centres it while it fits and lets it
        // scroll from its own edge once it does not.
        zoomed && "overflow-auto overscroll-contain",
      )}
    >
      {/* Only a real preview stands in while it loads: for an image with
          none, the tile's address serves the whole image, and loading it
          here too would stream the same picture twice. */}
      {natural !== null ? null : preview !== "preview" ? (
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
        onLoad={onLoad}
        onError={() => {
          setNatural(null);
          onShown(null);
          tries.loadFailed();
        }}
        style={size}
        className={
          natural === null
            ? "absolute max-h-full max-w-full opacity-0"
            : size === undefined
              ? "max-h-full max-w-full rounded-md object-contain"
              : "m-auto max-h-none max-w-none shrink-0 rounded-md"
        }
      />
    </div>
  );
}

/** What a doc image's large view shows of it: the editor's `DocImageViewInfo`, as far as it needs. */
export interface DocImageShown {
  readonly imageId: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly caption: string;
  readonly alt: string;
}

/** The address of a picture tried again: `?attempt=<n>` past the first try. */
const triedAddress = (address: string, attempt: number) =>
  attempt === 0 ? address : `${address}?attempt=${attempt + 1}`;

/**
 * A doc's image opened large: the same charcoal theater as a message's
 * picture (`ImageViewer`), with its top bar (the caption, or "Image", and
 * the image's size under it), the zoom group and its shortcuts, Copy
 * image, Save and close; then the image fitted to the stage, and its
 * caption under it. Escape, the close button or a press anywhere but the
 * image and the bars closes it, and the focus goes back where it was.
 *
 * Copy image and Save go through the main process (`onCopy`, `onSave`:
 * the main process fetches the bytes, the window never holds them); each
 * says how it went beside its button. A failed load says so with Try
 * again, which asks again with a new `?attempt=`.
 */
export function DocImageViewer({
  image,
  src,
  onSave,
  onCopy,
  onClose,
}: {
  image: DocImageShown;
  /** The image's `zeke-file:` address. */
  src: string;
  /** Saves the image; `null`, or why not. */
  onSave: () => Promise<string | null>;
  /** Copies the image; `null`, or why not. */
  onCopy: () => Promise<string | null>;
  /** Once it has closed. */
  onClose: () => void;
}) {
  const [closing, setClosing] = useState(false);
  const [opener] = useState(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<
    | { readonly kind: "copied" | "saved" }
    | { readonly kind: "failed"; readonly text: string }
    | null
  >(null);
  const holder = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const zoomed = natural !== null && zoom !== 1;
  const title = image.caption.trim() !== "" ? image.caption : "Image";
  const width = natural?.width ?? image.width;
  const height = natural?.height ?? image.height;

  useLayoutEffect(() => {
    const element = holder.current;
    if (!zoomed || element === null) {
      return undefined;
    }
    const measure = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [zoomed]);

  const close = () => setClosing(true);
  const zoomBy = (direction: 1 | -1) => {
    if (natural !== null) {
      setZoom((current) => steppedPdfZoom(current, direction));
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const shortcut = zoomShortcutOf(event);
    if (shortcut === undefined || shortcut === null) {
      return;
    }
    event.preventDefault();
    if (shortcut === 0) {
      setZoom(1);
    } else {
      zoomBy(shortcut);
    }
  };
  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (
      event.target instanceof Element &&
      event.target.closest("img, button, [data-lightbox-chrome]") === null
    ) {
      close();
    }
  };
  const copy = () => {
    setStatus(null);
    void onCopy().then((error) =>
      setStatus(error === null ? { kind: "copied" } : { kind: "failed", text: error }),
    );
  };
  const save = () => {
    setSaving(true);
    setStatus(null);
    void onSave().then((error) => {
      setSaving(false);
      setStatus(error === null ? { kind: "saved" } : { kind: "failed", text: error });
    });
  };
  const fit =
    natural !== null && stage.width > 0 && stage.height > 0
      ? Math.min(1, stage.width / natural.width, stage.height / natural.height)
      : 1;
  const size =
    zoomed && natural !== null
      ? { width: natural.width * fit * zoom, height: natural.height * fit * zoom }
      : undefined;

  return (
    <Dialog
      open={!closing}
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
        finalFocus={() => (opener !== null && opener.isConnected ? opener : null)}
        className="dark bg-reader-stage inset-title-bar:pt-(--title-bar-height) outline-none"
        onKeyDown={onKeyDown}
        onClick={onClick}
      >
        <header
          data-lightbox-chrome=""
          className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b pr-4 pl-5"
        >
          <div className="flex min-w-0 flex-1 basis-0 flex-col">
            <DialogTitle
              title={title}
              className="truncate font-sans text-[13px]/[18px] font-semibold"
            >
              {title}
            </DialogTitle>
            <DialogDescription className="truncate text-xs/4">
              {width !== null && height !== null ? `${width} × ${height}` : "Image in this doc"}
            </DialogDescription>
          </div>
          <ZoomGroup zoom={zoom} ready={natural !== null} onZoom={zoomBy} />
          <div className="flex min-w-0 flex-1 basis-0 items-center justify-end gap-1">
            <span
              role="status"
              className={status?.kind === "failed" ? "pr-1 text-xs/4 text-destructive" : "sr-only"}
            >
              {status === null
                ? ""
                : status.kind === "failed"
                  ? status.text
                  : status.kind === "copied"
                    ? "Image copied."
                    : "Image saved."}
            </span>
            <Button variant="secondary" size="md" onClick={copy}>
              {status?.kind === "copied" ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )}
              {status?.kind === "copied" ? "Copied" : "Copy image"}
            </Button>
            <Button variant="secondary" size="md" disabled={saving} onClick={save}>
              {saving ? (
                <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
              ) : (
                <DownloadIcon aria-hidden="true" />
              )}
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button variant="ghost" size="icon-md" aria-label="Close" onClick={close}>
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        </header>
        <div
          data-lightbox-stage=""
          className="flex min-h-0 flex-1 items-center justify-center gap-4 px-5 py-5"
        >
          {failed ? (
            <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3">
              <p role="alert" className="text-muted-foreground">
                {pictureNotLoadedSentence}
              </p>
              <Button
                variant="secondary"
                size="md"
                onClick={() => {
                  setFailed(false);
                  setAttempt((current) => current + 1);
                }}
              >
                Try again
              </Button>
            </div>
          ) : (
            <div
              ref={holder}
              className={cn(
                "relative flex size-full min-h-0 min-w-0 flex-1 items-center justify-center",
                zoomed && "overflow-auto overscroll-contain",
              )}
            >
              {natural === null ? (
                <LoaderCircleIcon
                  role="status"
                  aria-label="Loading the picture"
                  className="absolute size-6 animate-spin text-muted-foreground"
                />
              ) : null}
              <img
                key={attempt}
                src={triedAddress(src, attempt)}
                alt={image.alt.trim() !== "" ? image.alt : image.caption}
                decoding="async"
                draggable={false}
                onLoad={(event) => {
                  const loaded = event.currentTarget;
                  setNatural({
                    width: loaded.naturalWidth || image.width || 1,
                    height: loaded.naturalHeight || image.height || 1,
                  });
                }}
                onError={() => {
                  setNatural(null);
                  setFailed(true);
                }}
                style={size}
                className={
                  natural === null
                    ? "absolute max-h-full max-w-full opacity-0"
                    : size === undefined
                      ? "max-h-full max-w-full rounded-md object-contain"
                      : "m-auto max-h-none max-w-none shrink-0 rounded-md"
                }
              />
            </div>
          )}
        </div>
        {image.caption.trim() === "" ? null : (
          <footer
            data-lightbox-chrome=""
            className="flex shrink-0 justify-center border-t px-5 pt-3 pb-4"
          >
            <p className="max-w-[680px] text-center text-[13px]/5 whitespace-pre-wrap text-muted-foreground">
              {image.caption}
            </p>
          </footer>
        )}
      </DialogContent>
    </Dialog>
  );
}
