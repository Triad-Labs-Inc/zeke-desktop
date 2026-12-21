import type { PdfUnopenableReason } from "@zeke/shared";
import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import { LoaderCircleIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { fileGoneSentence, filePlaceOf, pdfNotLoadedSentence } from "../lib/messageFiles.ts";
import {
  clampedPageSize,
  type PdfDocument,
  PdfNotOpened,
  PdfOpenFailed,
  type PdfPageSize,
  pdfWork,
} from "../lib/pdf.ts";
import {
  anchorAt,
  fitWidthZoom,
  nearPages,
  type PdfAnchor,
  pageSizeIn,
  pageTopIn,
  pdfColumn,
  pdfFitMargin,
  pinchedPdfZoom,
  placedTop,
  scrollSpaceOf,
  scrollTopFor,
  scrollTopOf,
  shownPageNumber,
  steppedPdfZoom,
  virtualTopOf,
} from "../lib/pdfReader.ts";
import { useNow } from "../lib/useNow.ts";
import {
  type PdfReaderRequest,
  useFileState,
  useMessageFileActions,
} from "../lib/useMessageFiles.ts";
import { listScroller, listTextBox } from "./message-delete.tsx";
import { PdfToolbar } from "./pdf-toolbar.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent } from "./ui/dialog.tsx";

/**
 * A message's PDF opened in the window's one reader, over the whole
 * window, which `MessageFilesProvider` mounts while one is open. Built as
 * the large view of a picture is (`image-viewer.tsx`): a dialog the size
 * of the window, the strip under macOS's lights kept clear, the focus
 * back on the tile pressed (`opener`), closed by Escape, ✕, or a press
 * outside the pages, and by itself once its message is no longer on
 * screen (`gone`). Unlike the large view it follows the app's theme: its
 * white pages sit on a warm paper stage (`bg-pdf-stage`).
 *
 * Its top bar is `PdfToolbar` (`pdf-toolbar.tsx`). ‹ and ›, Page Up and
 * Page Down, and the Left and Right arrow keys (outside a button, with no
 * text selected and no page wider than the stage) show the page before
 * or after at the top of the stage. ⌘− and ⌘+ zoom (taken before the
 * app's menu, which would zoom the whole window), ⌘0 fits the width
 * again, and a pinch (a wheel with the Control key) zooms too; the page
 * at the top of the view stays there through a zoom.
 *
 * The PDF loads when the reader opens, never before: the main process
 * reads its bytes for it (`readPdf`, held in memory only) and pdf.js opens
 * them here (`pdfWork`, `lib/pdf.ts`, which says what keeps a PDF from
 * doing anything but being drawn). Every page's box is reserved before
 * anything is drawn (page 1's size for a page not read yet, corrected as
 * it comes near, the reading position kept), so nothing jumps; only the
 * pages within a view's height of the screen are mounted and drawn, each
 * canvas within `maxCanvasPixels`, sharp on a 2x display, so a PDF of a
 * hundred thousand pages costs what a few do; page 1 shows its preview
 * (the tile's picture) until it is drawn. Text lies over each page, transparent, for selection only;
 * links are drawn and never open. Closing destroys the document and the
 * loading task, and the bytes go with them: nothing is kept on the disk.
 *
 * A PDF locked with a password, or one pdf.js cannot read, says so here
 * with Save, and the main process makes its tile a card for the run
 * (`pdfOpenFailed`). A read that failed for the connection says so with
 * Try again, and the tile stays as it is.
 */
export function PdfReader({
  request,
  gone,
  onClose,
}: {
  request: PdfReaderRequest;
  /** Its message is no longer on screen: it closes. */
  gone: boolean;
  /** Once it has closed: the provider unmounts it. */
  onClose: () => void;
}) {
  const { file, place } = request;
  const [closing, setClosing] = useState(false);
  // "today at 10:12" stays true while the reader is open past midnight.
  const now = useNow(60_000);
  const state = useFileState(place.accountId, file.id);
  const { loaded, tryAgain, broke } = usePdf(request, state.unavailable);
  // Where the focus goes back should the tile be swapped for a card
  // meanwhile (a PDF found locked): the file's place in its message,
  // which stays, else the list's text box.
  const [focusAfter] = useState(() => {
    const holder = request.opener?.closest<HTMLElement>("[data-file-id]") ?? null;
    return { holder, textBox: listTextBox(holder), scroller: listScroller(holder) };
  });
  const [stageWidth, setStageWidth] = useState(0);
  // `null` while the zoom fits the width, else the person's own.
  const [chosenZoom, setChosenZoom] = useState<number | null>(null);
  const [shownPage, setShownPage] = useState(1);
  const pages = useRef<PdfPagesHandle>(null);
  const fitZoom = loaded.status === "open" ? fitWidthZoom(stageWidth, loaded.firstSize.width) : 1;
  const zoom = chosenZoom ?? fitZoom;
  const close = () => setClosing(true);
  const open = !closing && !gone;
  const zoomBy = (direction: 1 | -1) => setChosenZoom(steppedPdfZoom(zoom, direction));
  const showPage = (page: number) => pages.current?.showPage(page);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = pageStepOf(event);
    if (step !== 0 && loaded.status === "open") {
      event.preventDefault();
      showPage(shownPage + step);
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) {
      return;
    }
    if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      zoomBy(-1);
    } else if (event.key === "=" || event.key === "+") {
      event.preventDefault();
      zoomBy(1);
    } else if (event.key === "0") {
      event.preventDefault();
      setChosenZoom(null);
    }
  };
  // A press anywhere but a page and the bar's controls closes it, unless
  // it ends a selection of the pages' text.
  const onClick = (event: MouseEvent<HTMLElement>) => {
    const selection = window.getSelection();
    if (selection !== null && !selection.isCollapsed) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("[data-pdf-page], button, header") === null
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
        finalFocus={() => {
          if (request.opener !== null && request.opener.isConnected) {
            return request.opener;
          }
          const { holder, textBox, scroller } = focusAfter;
          const inPlace = holder?.isConnected === true ? holder.querySelector("button") : null;
          return (
            inPlace ??
            (textBox?.isConnected === true ? textBox : null) ??
            (scroller?.isConnected === true ? scroller : null)
          );
        }}
        // Under macOS's lights, the strip at the top stays clear (`inset-title-bar`).
        // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
        className="ph-no-capture inset-title-bar:pt-(--title-bar-height) outline-none"
        onKeyDown={onKeyDown}
        onClick={onClick}
      >
        <PdfToolbar
          request={request}
          now={now}
          open={
            loaded.status === "open"
              ? {
                  page: shownPage,
                  count: loaded.document.pageCount,
                  zoom,
                  fitting: chosenZoom === null,
                }
              : null
          }
          onPage={showPage}
          onZoomBy={zoomBy}
          onFitWidth={() => setChosenZoom(null)}
          onClose={close}
        />
        {state.unavailable ? (
          <ReaderLine>{fileGoneSentence}</ReaderLine>
        ) : loaded.status === "loading" ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <LoaderCircleIcon
              role="status"
              aria-label="Loading the PDF"
              className="size-6 animate-spin text-muted-foreground"
            />
          </div>
        ) : loaded.status === "unopenable" ? (
          <ReaderLine>{unopenableSentence(loaded.reason)}</ReaderLine>
        ) : loaded.status === "failed" ? (
          <ReaderLine
            action={
              <Button variant="secondary" size="md" onClick={tryAgain}>
                Try again
              </Button>
            }
          >
            {pdfNotLoadedSentence}
          </ReaderLine>
        ) : (
          <PdfPages
            ref={pages}
            document={loaded.document}
            firstSize={loaded.firstSize}
            zoom={zoom}
            previewUrl={
              file.hasPreview && !state.tileRefused
                ? messageFileUrl(filePlaceOf(place, request.messageId, file.id), "preview")
                : null
            }
            onStageWidth={setStageWidth}
            onZoom={setChosenZoom}
            onShownPage={setShownPage}
            onBroken={broke}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

const unopenableSentence = (reason: PdfUnopenableReason) =>
  reason === "locked"
    ? "This PDF is locked with a password. Download it instead."
    : "This PDF can't be opened here. Download it instead.";

/**
 * The page a key moves to from the page shown: +1 for Page Down (and the
 * Right arrow), −1 for Page Up (and the Left arrow), 0 for any other key.
 * The arrows only outside a button, with no text selected, and while no
 * page is wider than the stage, where they scroll it sideways.
 */
const pageStepOf = (event: KeyboardEvent<HTMLElement>): 1 | -1 | 0 => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return 0;
  }
  if (event.key === "PageDown" || event.key === "PageUp") {
    return event.key === "PageDown" ? 1 : -1;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
    return 0;
  }
  const selection = window.getSelection();
  const stage = event.currentTarget.querySelector("[data-pdf-stage]");
  if (
    (event.target instanceof Element && event.target.closest("button") !== null) ||
    (selection !== null && !selection.isCollapsed) ||
    (stage !== null && stage.scrollWidth > stage.clientWidth)
  ) {
    return 0;
  }
  return event.key === "ArrowRight" ? 1 : -1;
};

function ReaderLine({ children, action }: { children: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5">
      <p role="alert" className="text-center text-muted-foreground">
        {children}
      </p>
      {action}
    </div>
  );
}

/** Where opening the PDF stands. */
type LoadedPdf =
  | { readonly status: "loading" }
  | {
      readonly status: "open";
      readonly document: PdfDocument;
      /** Page 1's size at 100%, which every page not read yet is taken to have. */
      readonly firstSize: PdfPageSize;
    }
  | { readonly status: "unopenable"; readonly reason: PdfUnopenableReason }
  | { readonly status: "failed" };

/**
 * Reads the PDF's bytes through the main process and opens them, once per
 * try (`attempt`, which Try again moves on); a try's document is
 * destroyed when the reader goes or another try starts, and the bytes
 * with it (pdf.js takes them over). Nothing is asked of a file already
 * gone. Only pdf.js's own verdict on the bytes ({@link PdfOpenFailed})
 * makes the PDF `unopenable` and tells the main process; anything else
 * (the connection, pdf.js that could not open it now) is `failed`.
 */
function usePdf(
  request: PdfReaderRequest,
  unavailable: boolean,
): {
  readonly loaded: LoadedPdf;
  readonly tryAgain: () => void;
  /** pdf.js's worker broke under the open document: it is `failed`, with Try again. */
  readonly broke: () => void;
} {
  const actions = useMessageFileActions();
  const [attempt, setAttempt] = useState(0);
  // What the latest try found, and which try found it: an earlier try's
  // answer reads as loading.
  const [found, setFound] = useState<{ readonly attempt: number; readonly loaded: LoadedPdf }>({
    attempt: 0,
    loaded: { status: "loading" },
  });
  const { place, messageId, file } = request;
  const tryAgain = useCallback(() => setAttempt((now) => now + 1), []);

  useEffect(() => {
    if (unavailable) {
      return undefined;
    }
    const run = { alive: true };
    let cancelOpen: (() => void) | null = null;
    let opened: PdfDocument | null = null;
    const settle = (loaded: LoadedPdf) => {
      if (run.alive) {
        setFound({ attempt, loaded });
      }
    };
    void (async () => {
      const answer = await actions
        .readPdf(filePlaceOf(place, messageId, file.id))
        .catch(() => ({ status: "unavailable" as const }));
      if (!run.alive) {
        return;
      }
      if (answer.status !== "ok") {
        // A file gone shows through the files view (`unavailable`).
        settle({ status: "failed" });
        return;
      }
      const opening = pdfWork.open(answer.bytes);
      cancelOpen = () => opening.cancel();
      let document: PdfDocument;
      try {
        document = await opening.document;
      } catch (error) {
        if (error instanceof PdfOpenFailed) {
          settle({ status: "unopenable", reason: error.reason });
          if (run.alive) {
            void actions.pdfOpenFailed(place.accountId, file.id, error.reason);
          }
        } else {
          settle({ status: "failed" });
        }
        return;
      }
      if (!run.alive) {
        void document.close();
        return;
      }
      opened = document;
      const first = await document.pageSize(1).catch(() => null);
      settle(
        first === null
          ? { status: "failed" }
          : {
              status: "open",
              document,
              firstSize: clampedPageSize(first.width, first.height),
            },
      );
    })();
    return () => {
      run.alive = false;
      cancelOpen?.();
      void opened?.close();
    };
  }, [actions, place, messageId, file.id, unavailable, attempt]);

  const broke = useCallback(() => setFound({ attempt, loaded: { status: "failed" } }), [attempt]);
  const loaded: LoadedPdf = found.attempt === attempt ? found.loaded : { status: "loading" };
  return { loaded, tryAgain, broke };
}

/** What the reader asks of its column of pages. */
interface PdfPagesHandle {
  /** Puts the page (from 1, held to the PDF's) at the top of the stage. */
  readonly showPage: (page: number) => void;
}

/**
 * The column of pages, in a stage that scrolls both ways. It holds a box
 * as tall as the whole column ({@link pageTopIn} past the last page; held
 * to `maxColumnHeight`, a scroll then moving further, `scrollSpaceOf`),
 * and mounts only the pages near the view ({@link nearPages}), each
 * placed at its top: the pages above and below are space, not elements,
 * so a PDF of a hundred thousand pages mounts a handful. A page's own size is read
 * once it comes near; until then it takes page 1's. It keeps the reading
 * position (the page at the top and how far down it) through a zoom or a
 * page's size arriving, measures its width for fit width, takes a pinch
 * (a wheel with the Control key, which needs a listener that may prevent
 * it), and says which page is in the middle of the view, or the page
 * `showPage` put at its top while the view stays there. A selection of
 * text on a page scrolled out of reach goes with the page's text layer.
 * pdf.js's worker breaking under it (`PdfNotOpened` from a page's size or
 * drawing) is `onBroken`, which turns the reader to Try again.
 */
function PdfPages({
  ref,
  document,
  firstSize,
  zoom,
  previewUrl,
  onStageWidth,
  onZoom,
  onShownPage,
  onBroken,
}: {
  ref: Ref<PdfPagesHandle>;
  document: PdfDocument;
  firstSize: PdfPageSize;
  zoom: number;
  previewUrl: string | null;
  onStageWidth: (width: number) => void;
  onZoom: (zoom: number) => void;
  onShownPage: (page: number) => void;
  onBroken: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  // The sizes read so far, by page index from 0.
  const [read, setRead] = useState<ReadonlyMap<number, PdfPageSize>>(() => new Map());
  const column = useMemo(
    () => pdfColumn(document.pageCount, firstSize, read),
    [document.pageCount, firstSize, read],
  );
  const [view, setView] = useState({ top: 0, height: 0 });
  const anchor = useRef<PdfAnchor>({ page: 0, fraction: 0 });
  // The page `showPage` put at the top (from 1) and the scroll it left:
  // named while the view stays there, though the middle shows the next.
  const shown = useRef<{ page: number; scrollTop: number } | null>(null);
  // The pages whose size was asked for, so each is asked once.
  const asked = useRef(new Set<number>([0]));
  const zoomNow = useRef(zoom);
  useLayoutEffect(() => {
    zoomNow.current = zoom;
  }, [zoom]);

  useLayoutEffect(() => {
    const element = stage.current;
    if (element === null) {
      return undefined;
    }
    onStageWidth(element.clientWidth);
    const observer = new ResizeObserver(() => {
      onStageWidth(element.clientWidth);
      setView({ top: element.scrollTop, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [onStageWidth]);

  const total = pageTopIn(column, column.count, zoom);
  const space = useMemo(() => scrollSpaceOf(total, view.height), [total, view.height]);

  // Keep the page at the top where it was, whatever moved the column.
  useLayoutEffect(() => {
    const element = stage.current;
    if (element !== null) {
      element.scrollTop = scrollTopFor(scrollTopOf(anchor.current, column, zoom), space);
      // Place the pages from where the stage now is, not from the last
      // scroll's position: no frame shows them where they were.
      setView({ top: element.scrollTop, height: element.clientHeight });
    }
  }, [column, zoom, space]);

  useEffect(() => {
    const element = stage.current;
    if (element === null) {
      return undefined;
    }
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        return;
      }
      event.preventDefault();
      onZoom(pinchedPdfZoom(zoomNow.current, event.deltaY));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [onZoom]);

  const virtualTop = virtualTopOf(view.top, space);
  const near = nearPages(column, zoom, virtualTop, view.height);

  // Read the sizes of the pages that came near, once each.
  useEffect(() => {
    for (let index = near.from; index <= near.to; index++) {
      if (asked.current.has(index)) {
        continue;
      }
      asked.current.add(index);
      document.pageSize(index + 1).then(
        (size) =>
          setRead((before) => new Map(before).set(index, clampedPageSize(size.width, size.height))),
        // A size that could not be read keeps page 1's, unless the worker broke.
        (error: unknown) => {
          if (error instanceof PdfNotOpened) {
            onBroken();
          }
        },
      );
    }
  }, [document, near.from, near.to, onBroken]);

  useImperativeHandle(
    ref,
    () => ({
      showPage: (page) => {
        const element = stage.current;
        if (element === null || column.count === 0) {
          return;
        }
        const index = Math.min(Math.max(Math.round(page) - 1, 0), column.count - 1);
        anchor.current = { page: index, fraction: 0 };
        element.scrollTop = scrollTopFor(scrollTopOf(anchor.current, column, zoom), space);
        shown.current = { page: index + 1, scrollTop: element.scrollTop };
        onShownPage(index + 1);
        setView({ top: element.scrollTop, height: element.clientHeight });
      },
    }),
    [column, zoom, space, onShownPage],
  );

  const onScroll = () => {
    const element = stage.current;
    if (element === null) {
      return;
    }
    const jumped = shown.current;
    if (jumped !== null && Math.abs(element.scrollTop - jumped.scrollTop) < 1) {
      onShownPage(jumped.page);
      setView({ top: element.scrollTop, height: element.clientHeight });
      return;
    }
    shown.current = null;
    const top = virtualTopOf(element.scrollTop, space);
    anchor.current = anchorAt(column, zoom, top);
    onShownPage(shownPageNumber(column, zoom, top, element.clientHeight));
    setView({ top: element.scrollTop, height: element.clientHeight });
  };

  const pages: Array<ReactNode> = [];
  for (let index = near.from; index <= near.to; index++) {
    const size = pageSizeIn(column, index);
    pages.push(
      <PdfPage
        key={index}
        document={document}
        pageNumber={index + 1}
        top={placedTop(pageTopIn(column, index, zoom), view.top, space)}
        width={size.width * zoom}
        height={size.height * zoom}
        zoom={zoom}
        previewUrl={index === 0 ? previewUrl : null}
        onBroken={onBroken}
      />,
    );
  }

  return (
    <div
      ref={stage}
      data-pdf-stage=""
      onScroll={onScroll}
      // `overflow-anchor: none`: the reader keeps its own reading position.
      className="min-h-0 flex-1 overflow-auto overscroll-contain bg-pdf-stage [overflow-anchor:none]"
    >
      <div
        className="relative"
        style={{
          height: space.height,
          width: `max(100%, ${column.widest * zoom + 2 * pdfFitMargin}px)`,
        }}
      >
        {pages}
      </div>
    </div>
  );
}

const emptyCanvases = (holder: HTMLElement) => {
  for (const canvas of holder.querySelectorAll("canvas")) {
    canvas.width = 0;
    canvas.height = 0;
  }
};

/**
 * One page, mounted only while near the view: a white box of its size at
 * `top`, drawn at the zoom and the display's pixel ratio, with its text
 * over it, and let go (canvas emptied, text taken away, its resources
 * released) once it is unmounted. A new zoom draws it again on a canvas
 * of its own and swaps it in when done, the old one stretched meanwhile.
 * Page 1 shows its preview until it is drawn.
 */
const PdfPage = memo(function PdfPage({
  document,
  pageNumber,
  top,
  width,
  height,
  zoom,
  previewUrl,
  onBroken,
}: {
  document: PdfDocument;
  pageNumber: number;
  top: number;
  width: number;
  height: number;
  zoom: number;
  previewUrl: string | null;
  onBroken: () => void;
}) {
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const holder = canvasHolder.current;
    const text = textLayer.current;
    if (holder === null || text === null) {
      return undefined;
    }
    const canvas = window.document.createElement("canvas");
    canvas.className = "absolute inset-0 size-full";
    const drawing = document.draw(pageNumber, canvas, zoom, window.devicePixelRatio || 1);
    const texts = document.drawText(pageNumber, text, zoom);
    let current = true;
    drawing.done.then(
      (result) => {
        if (!current || result !== "drawn") {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        emptyCanvases(holder);
        holder.replaceChildren(canvas);
        setDrawn(true);
      },
      (error: unknown) => {
        canvas.width = 0;
        canvas.height = 0;
        if (current && error instanceof PdfNotOpened) {
          onBroken();
        }
      },
    );
    texts.done.catch((error: unknown) => {
      if (current && error instanceof PdfNotOpened) {
        onBroken();
      }
    });
    return () => {
      current = false;
      drawing.cancel();
      texts.cancel();
    };
  }, [document, pageNumber, zoom, onBroken]);

  // Far from view (unmounted) or the reader closing: the bitmap, the text
  // and the page's resources go at once, not with the DOM's collection.
  useEffect(() => {
    const holder = canvasHolder.current;
    const text = textLayer.current;
    return () => {
      if (holder !== null) {
        emptyCanvases(holder);
      }
      text?.replaceChildren();
      document.release(pageNumber);
    };
  }, [document, pageNumber]);

  return (
    <div
      data-pdf-page={pageNumber}
      role="group"
      aria-label={`Page ${pageNumber}`}
      style={{ top, width, height }}
      className="absolute left-1/2 -translate-x-1/2 overflow-hidden bg-white shadow-md ring-1 ring-black/8"
    >
      {previewUrl !== null && !drawn ? (
        <img
          src={previewUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute inset-0 size-full object-cover object-top"
        />
      ) : null}
      <div ref={canvasHolder} className="absolute inset-0" />
      <div ref={textLayer} className="pdf-text-layer" />
    </div>
  );
});
