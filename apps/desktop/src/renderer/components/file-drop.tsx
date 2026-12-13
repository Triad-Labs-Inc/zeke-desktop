import type { DraftPlace } from "@zeke/shared";
import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { maxFileSizeWords } from "@zeke/shared/fileSizes";
import { UploadIcon } from "lucide-react";
import type { DragEvent } from "react";
import { isOutsideFileDrag } from "../lib/fileDrags.ts";
import { useAttachmentActions, useFileDrag } from "../lib/useAttachments.ts";

/**
 * What the drop area says under its title: "Up to 10 files per message ·
 * 1 GB max per file". The size is `maxFileSizeWords`, the words the tray's
 * "too large" problem uses too, though the limit itself is 1 GiB.
 */
export const dropLimitsLine = `Up to ${maxFilesPerMessage} files per message · ${maxFileSizeWords} max per file`;

/**
 * Accepts a `dragover` carrying outside files (unless a nested target already
 * prevented default), setting `dropEffect = "copy"`.
 */
export function acceptOutsideFileDragOver(event: DragEvent<HTMLElement>) {
  if (event.defaultPrevented || !isOutsideFileDrag(event.dataTransfer.types)) {
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
}

/**
 * Takes the files from an outside file `drop` (unless a nested target already
 * prevented default), calling `event.preventDefault()` when files are present.
 */
export function takeOutsideDroppedFiles(event: DragEvent<HTMLElement>): ReadonlyArray<File> | null {
  if (event.defaultPrevented || !isOutsideFileDrag(event.dataTransfer.types)) {
    return null;
  }
  const files = Array.from(event.dataTransfer.files);
  if (files.length === 0) {
    return null;
  }
  event.preventDefault();
  return files;
}

/**
 * Props that make an element accept files dragged from outside the window
 * (`onFiles`), or `{}` when dropping is not allowed (`null`). Only outside
 * file drags count, so dragging selected text stays untouched, and drops
 * already handled by a nested target (`event.defaultPrevented`) are left
 * alone.
 */
export function outsideFileDropProps(onFiles: ((files: ReadonlyArray<File>) => void) | null) {
  if (onFiles === null) {
    return {};
  }
  return {
    onDragOver: acceptOutsideFileDragOver,
    onDrop: (event: DragEvent<HTMLElement>) => {
      const files = takeOutsideDroppedFiles(event);
      if (files !== null) {
        onFiles(files);
      }
    },
  };
}

/**
 * The props that make an element (a list of messages with its text box)
 * take files dropped on it, adding them to the box of `draft`; none for
 * `null`, where the person cannot post.
 */
export function useFileDrop(draft: DraftPlace | null) {
  const actions = useAttachmentActions();
  return outsideFileDropProps(
    draft === null
      ? null
      : (files) => {
          void actions.addFiles(draft, files);
        },
  );
}

const dropFrameClass = "rounded-lg border-[1.5px] border-dashed border-clay/70";

/**
 * Over a list of messages while files are dragged over the window: a
 * calm area with a 1.5px dashed clay hairline (no stripe), an upload icon
 * in a ring, `title` ("Drop files to attach to #general") and the limits.
 * It covers the list (its parent is `relative`), and a drop on it goes to
 * the element that `useFileDrop` made a drop target.
 */
export function FileDropOverlay({ title }: { title: string }) {
  const dragging = useFileDrag();
  if (!dragging) {
    return null;
  }
  return (
    <div className="absolute inset-0 z-20 flex bg-background p-2.5">
      <div
        className={`flex flex-1 flex-col items-center justify-center gap-1.5 bg-clay/5 px-6 text-center ${dropFrameClass}`}
      >
        <span
          aria-hidden="true"
          className="mb-1 flex size-11 items-center justify-center rounded-full border border-clay/30 bg-card text-clay"
        >
          <UploadIcon className="size-5" />
        </span>
        {/* Some screen readers do not announce a live region that mounts
            with its text. Kept so on purpose: one always mounted, empty,
            would be a second status in the list and the thread panel,
            beside their loading lines. */}
        <p role="status" className="text-sm/[22px] font-semibold wrap-anywhere">
          {title}
        </p>
        <p className="text-xs/[18px] text-muted-foreground">{dropLimitsLine}</p>
      </div>
    </div>
  );
}

/**
 * Over an editable doc while files are dragged over the window: transparent
 * and `pointer-events-none` so the text stays visible and drops still hit
 * the exact block underneath. Kept as a leaf so only this outline re-renders
 * on file drag events.
 */
export function FileDropFrame() {
  const dragging = useFileDrag();
  if (!dragging) {
    return null;
  }
  return (
    <div
      aria-hidden="true"
      data-file-drop-frame=""
      className={`pointer-events-none absolute inset-2.5 z-20 ${dropFrameClass}`}
    />
  );
}
