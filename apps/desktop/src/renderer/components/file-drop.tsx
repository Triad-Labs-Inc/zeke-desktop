import type { DraftPlace } from "@zeke/shared";
import { maxFileSize, maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { UploadIcon } from "lucide-react";
import type { DragEvent } from "react";
import { isFileDrag } from "../lib/fileWords.ts";
import { fileDropAttribute, useAttachmentActions, useFileDrag } from "../lib/useAttachments.ts";

/** What the drop area says under its title: "Up to 10 files, 100 MB each". */
export const dropLimitsLine = `Up to ${maxFilesPerMessage} files, ${formatFileSize(maxFileSize)} each`;

/**
 * The props that make an element (a list of messages with its text box)
 * take files dropped on it, adding them to the box of `draft`; none for
 * `null`, where the person cannot post. Only a drag of files counts: a
 * drag of selected text is left to the page, so text still drops into
 * the text box.
 */
export function useFileDrop(draft: DraftPlace | null) {
  const actions = useAttachmentActions();
  if (draft === null) {
    return {};
  }
  return {
    [fileDropAttribute]: "",
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (isFileDrag(event.dataTransfer.types)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!isFileDrag(event.dataTransfer.types)) {
        return;
      }
      event.preventDefault();
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) {
        void actions.addFiles(draft, files);
      }
    },
  };
}

/**
 * Over a list of messages while files are dragged over the window: a
 * dashed clay area with an upload icon, `title` ("Drop to add to
 * #general") and the limits. It covers the list (its parent is
 * `relative`), and a drop on it goes to the element that `useFileDrop`
 * made a drop target.
 */
export function FileDropOverlay({ title }: { title: string }) {
  const dragging = useFileDrag();
  if (!dragging) {
    return null;
  }
  return (
    <div className="absolute inset-0 z-20 flex bg-background p-2.5">
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-lg border-[1.5px] border-dashed border-clay bg-clay/5 px-6 text-center">
        <UploadIcon aria-hidden="true" className="size-[22px] text-clay" />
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
