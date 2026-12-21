import { DownloadIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useRef, useState } from "react";
import { steppedPdfZoom } from "../lib/pdfReader.ts";
import type { DocImageSaveOutcome } from "../lib/useDocMedia.ts";
import { usePictureTries } from "../lib/useMessageFiles.ts";
import {
  CopyImageButton,
  FittedPicture,
  isPressOutsidePicture,
  PictureNotLoaded,
  PictureSpinner,
  ZoomGroup,
  zoomShortcutOf,
} from "./lightbox-parts.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog.tsx";

/** What a doc image's large view shows of it: the editor's `DocImageViewInfo`, as far as it needs. */
export interface DocImageShown {
  readonly imageId: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly caption: string;
  readonly alt: string;
}

/**
 * A doc's image opened large: the same charcoal theater as a message's
 * picture (`ImageViewer`), with its top bar (the caption, or "Image", and
 * the image's size under it), the zoom group and its shortcuts, Copy
 * image, Save and close; then the image fitted to the stage, and its
 * caption under it. Escape, the close button or a press anywhere but the
 * image and the bars closes it, and the focus goes back where it was.
 *
 * Copy image copies the picture on screen, as a message's does
 * (`CopyImageButton`). Save goes through the main process (`onSave`: the
 * main process has the bytes, the window never holds them) and says how
 * it went beside its button; one save at a time. A failed load says so
 * with Try again, which asks again with a new `?attempt=`.
 */
export function DocImageViewer({
  image,
  src,
  copyImageAt,
  onSave,
  onClose,
}: {
  image: DocImageShown;
  /** The image's `zeke-file:` address. */
  src: string;
  /** Copies the picture under a point of the window (`window.zeke.copyImageAt`). */
  copyImageAt: (x: number, y: number) => Promise<boolean>;
  /** Saves the image; reports saved, canceled, or failed with a reason. */
  onSave: () => Promise<DocImageSaveOutcome>;
  /** Once it has closed. */
  onClose: () => void;
}) {
  const [closing, setClosing] = useState(false);
  const [opener] = useState(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const tries = usePictureTries(0);
  // The whole picture once it loaded; zoom and Copy image wait for it.
  const [shown, setShown] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  // The state renders late for a second press in the same frame; the ref does not.
  const savingNow = useRef(false);
  const [saveStatus, setSaveStatus] = useState<
    { readonly kind: "saved" } | { readonly kind: "failed"; readonly text: string } | null
  >(null);
  const title = image.caption.trim() !== "" ? image.caption : "Image";
  const width = shown?.naturalWidth || image.width;
  const height = shown?.naturalHeight || image.height;

  const close = () => setClosing(true);
  const zoomBy = (direction: 1 | -1) => {
    if (shown !== null) {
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
    if (isPressOutsidePicture(event)) {
      close();
    }
  };
  const save = () => {
    if (savingNow.current) {
      return;
    }
    savingNow.current = true;
    setSaving(true);
    setSaveStatus(null);
    void onSave().then((outcome) => {
      savingNow.current = false;
      setSaving(false);
      setSaveStatus(
        outcome.kind === "saved"
          ? { kind: "saved" }
          : outcome.kind === "failed"
            ? { kind: "failed", text: outcome.message }
            : null,
      );
    });
  };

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
        // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
        className="ph-no-capture dark bg-reader-stage inset-title-bar:pt-(--title-bar-height) outline-none"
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
          <ZoomGroup zoom={zoom} ready={shown !== null} onZoom={zoomBy} />
          <div className="flex min-w-0 flex-1 basis-0 items-center justify-end gap-1">
            <CopyImageButton image={shown} copyImageAt={copyImageAt} />
            <span
              role="status"
              className={
                saveStatus?.kind === "failed" ? "pr-1 text-xs/4 text-destructive" : "sr-only"
              }
            >
              {saveStatus === null
                ? ""
                : saveStatus.kind === "failed"
                  ? saveStatus.text
                  : "Image saved."}
            </span>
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
          {tries.failed ? (
            <PictureNotLoaded onTryAgain={tries.tryAgain} />
          ) : (
            <FittedPicture
              src={tries.addressOf(src)}
              alt={image.alt.trim() !== "" ? image.alt : image.caption}
              zoom={zoom}
              size={image}
              placeholder={<PictureSpinner />}
              onShown={setShown}
              onFailed={() => {
                setShown(null);
                setZoom(1);
                tries.loadFailed();
              }}
            />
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
