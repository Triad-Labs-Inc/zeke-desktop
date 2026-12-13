import { CheckIcon, CopyIcon, LoaderCircleIcon, MinusIcon, PlusIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { copyImageOnScreen } from "../lib/clipboard.ts";
import { pictureNotLoadedSentence } from "../lib/messageFiles.ts";
import { maxPdfZoom, minPdfZoom, pdfZoomWords } from "../lib/pdfReader.ts";
import { useCopyFeedback } from "../lib/useCopyFeedback.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

/**
 * What a message's picture opened large (`ImageViewer`) and a doc's image
 * opened large (`DocImageViewer`) share: the picture fitted to the stage
 * and zoomed, the zoom group and its shortcuts, and Copy image.
 */

/**
 * The zoom a key asks for in a large view: −1 or +1 for ⌘− and ⌘+ (taken
 * before the app's menu, which would zoom the whole window), 0 for ⌘0
 * (fitted again), `null` for another key with ⌘, `undefined` without it.
 */
export const zoomShortcutOf = (
  event: KeyboardEvent<HTMLElement>,
): -1 | 0 | 1 | null | undefined => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) {
    return undefined;
  }
  if (event.key === "-" || event.key === "_") return -1;
  if (event.key === "=" || event.key === "+") return 1;
  if (event.key === "0") return 0;
  return null;
};

/** Whether a press landed anywhere but the picture, the buttons and the bars (`data-lightbox-chrome`). */
export const isPressOutsidePicture = (event: MouseEvent<HTMLElement>) =>
  event.target instanceof Element &&
  event.target.closest("img, button, [data-lightbox-chrome]") === null;

/** A large view's −, the zoom and +, which wait for the whole picture (`ready`). */
export function ZoomGroup({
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
 * until it loaded), copied as the window copies every picture: Chromium
 * copies what it drew under a point (`copyImageAt`, see
 * `copyImageOnScreen`), so every kind it shows copies, a GIF and a WebP
 * too. "Copied" for a moment once done, and "Couldn't copy the image."
 * beside it once it failed, until the next try; one copy at a time.
 */
export function CopyImageButton({
  image,
  copyImageAt,
}: {
  image: HTMLImageElement | null;
  copyImageAt: (x: number, y: number) => Promise<boolean>;
}) {
  const { result, copyWith } = useCopyFeedback(copyFailedLog, { reportFailure: true });
  const [copying, setCopying] = useState(false);
  // The state renders late for a second press in the same frame; the ref does not.
  const busy = useRef(false);
  const copy = () => {
    if (image === null || busy.current) {
      return;
    }
    busy.current = true;
    setCopying(true);
    void copyWith(() => copyImageOnScreen(image, copyImageAt, copyFailedLog)).finally(() => {
      busy.current = false;
      setCopying(false);
    });
  };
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
        disabled={image === null || copying}
        onClick={copy}
      >
        {result === "copied" ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
        {result === "copied" ? "Copied" : "Copy image"}
      </Button>
    </>
  );
}

/** The spinner a large picture shows while it loads with nothing to stand in for it. */
export function PictureSpinner() {
  return (
    <LoaderCircleIcon
      role="status"
      aria-label="Loading the picture"
      className="absolute size-6 animate-spin text-muted-foreground"
    />
  );
}

/** What the stage says once a large picture failed to load, with Try again. */
export function PictureNotLoaded({ onTryAgain }: { onTryAgain: () => void }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3">
      <p role="alert" className="text-muted-foreground">
        {pictureNotLoadedSentence}
      </p>
      <Button variant="secondary" size="md" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}

interface PictureSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The whole picture at `src`, as large as the stage lets it be, its shape
 * kept, at `zoom` of that (scrolling once larger than the stage). Until it
 * loads, `placeholder` (a scaled-up preview or a spinner) and the picture
 * hidden; `onShown` hears its `<img>` once it loaded, `onFailed` once a
 * load failed. `size` stands in for a picture whose own size the browser
 * does not say.
 */
export function FittedPicture({
  src,
  alt,
  zoom,
  size,
  placeholder,
  onShown,
  onFailed,
}: {
  src: string;
  alt: string;
  zoom: number;
  size: { readonly width: number | null; readonly height: number | null };
  placeholder: ReactNode;
  onShown: (image: HTMLImageElement) => void;
  onFailed: () => void;
}) {
  // The picture's own size once it loaded; `null` until then.
  const [natural, setNatural] = useState<PictureSize | null>(null);
  const holder = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<PictureSize>({ width: 0, height: 0 });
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

  const onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const image = event.currentTarget;
    setNatural({
      width: image.naturalWidth || size.width || 1,
      height: image.naturalHeight || size.height || 1,
    });
    onShown(image);
  };
  // Fitted to the stage (never past its own size), then zoomed; a stage
  // not laid out counts as large enough.
  const fit =
    natural !== null && stage.width > 0 && stage.height > 0
      ? Math.min(1, stage.width / natural.width, stage.height / natural.height)
      : 1;
  const drawn =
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
      {natural === null ? placeholder : null}
      <img
        src={src}
        alt={alt}
        decoding="async"
        draggable={false}
        onLoad={onLoad}
        onError={() => {
          setNatural(null);
          onFailed();
        }}
        style={drawn}
        className={
          natural === null
            ? "absolute max-h-full max-w-full opacity-0"
            : drawn === undefined
              ? "max-h-full max-w-full rounded-md object-contain"
              : "m-auto max-h-none max-w-none shrink-0 rounded-md"
        }
      />
    </div>
  );
}
