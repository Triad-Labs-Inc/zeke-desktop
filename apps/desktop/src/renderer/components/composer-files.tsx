import type { DraftPlace } from "@zeke/shared";
import { ImageIcon, PlusIcon, XIcon } from "lucide-react";
import { fileDetail, uploadPercent } from "../lib/fileWords.ts";
import { type AttachmentEncoded, useAttachmentActions } from "../lib/useAttachments.ts";
import type { ComposerFiles } from "../lib/useComposerFiles.ts";
import { FileTile } from "./file-tile.tsx";
import { Button } from "./ui/button.tsx";
import { Progress } from "./ui/progress.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The files in a message box: the "+" button that opens the chooser, the
 * tray between the text and the bottom row, and the lines under the box.
 * What they show is the main process's (`DraftAttachmentsView`); these
 * parts only draw it and pass the person's presses on.
 */

/** The bottom row's "+": opens the system's file chooser for the box. */
export function AddFilesButton({ draft, disabled }: { draft: DraftPlace; disabled: boolean }) {
  const actions = useAttachmentActions();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-row"
            className="w-7"
            aria-label="Add files"
            disabled={disabled}
            onClick={() => actions.chooseFiles(draft)}
          />
        }
      >
        <PlusIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="top">Add files</TooltipContent>
    </Tooltip>
  );
}

/** The dark cross at a tray item's top right corner, which takes the file out of the box. */
function RemoveButton({ name, onRemove }: { name: string; onRemove: () => Promise<unknown> }) {
  return (
    <Button
      variant="badge"
      size="badge"
      aria-label={`Remove ${name}`}
      className="absolute -top-1.5 -right-1.5 z-10"
      onClick={onRemove}
    >
      <XIcon aria-hidden="true" strokeWidth={4} />
    </Button>
  );
}

/** An upload's bar, 4 high, along the bottom of a tray item. */
function UploadBar({ attachment }: { attachment: AttachmentEncoded }) {
  const percent = uploadPercent(attachment.uploadedBytes, attachment.size);
  return (
    <Progress
      tone="overlay"
      aria-label={`Uploading ${attachment.name}`}
      value={percent}
      max={100}
      getValueLabel={() => `${percent}%`}
      className="absolute right-2 bottom-2 left-2 w-auto"
    />
  );
}

/**
 * The files of a box, in the order attached, wrapping with a gap of 10.
 *
 * - An image (one of the kinds a message shows) is a 64-pixel square tile
 *   of the small preview the window made of it (`imageUrls`), never the
 *   original, and an image icon until then, or for good when no preview
 *   can be made (too large a file, too many pixels, no readable header).
 * - Any other file is a {@link FileTile} with its type and size.
 * - While uploading, an item is dimmed with its bar along its bottom;
 *   waiting shows no bar (the offline line under the box says why).
 * - Too large or failed, it is a file tile with the destructive outline
 *   and the problem: too large says its size and the limit, failed offers
 *   Try again (`canRetry`), except a file that needs adding again.
 *
 * Each has a remove button at its top right, named for its file.
 * `focusText` gives the focus back to the box's text once a removed
 * item's button is gone.
 */
export function AttachmentTray({
  draft,
  attachments,
  imageUrls,
  focusText,
}: {
  draft: DraftPlace;
  attachments: ReadonlyArray<AttachmentEncoded>;
  imageUrls: ReadonlyMap<string, string>;
  focusText: () => void;
}) {
  const actions = useAttachmentActions();
  if (attachments.length === 0) {
    return null;
  }
  return (
    <ul aria-label="Files to send" className="flex flex-wrap gap-2.5 px-3.5 pt-2 pb-1.5">
      {attachments.map((attachment) => {
        const remove = () => {
          focusText();
          return actions.remove(draft, attachment.id);
        };
        const uploading = attachment.status === "uploading";
        const removeButton = <RemoveButton name={attachment.name} onRemove={remove} />;
        if (attachment.status === "too-large" || attachment.status === "failed") {
          return (
            <li key={attachment.id}>
              <FileTile
                name={attachment.name}
                problem
                detail={
                  attachment.canRetry ? (
                    <>
                      {attachment.problem}{" "}
                      <Button
                        variant="inline"
                        size="inline"
                        className="font-semibold text-destructive underline decoration-1"
                        aria-label={`Try again: ${attachment.name}`}
                        onClick={() => actions.retry(draft, attachment.id)}
                      >
                        Try again
                      </Button>
                    </>
                  ) : (
                    attachment.problem
                  )
                }
              >
                {removeButton}
              </FileTile>
            </li>
          );
        }
        if (attachment.kind !== null) {
          const url = imageUrls.get(attachment.id);
          return (
            <li key={attachment.id} className="relative size-16 shrink-0">
              {url === undefined ? (
                <span
                  aria-label={attachment.name}
                  role="img"
                  className="flex size-16 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                >
                  <ImageIcon aria-hidden="true" className="size-5" />
                </span>
              ) : (
                <img
                  src={url}
                  alt={attachment.name}
                  title={attachment.name}
                  className="size-16 rounded-lg object-cover"
                />
              )}
              {uploading ? (
                <>
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 rounded-lg bg-background/45"
                  />
                  <UploadBar attachment={attachment} />
                </>
              ) : null}
              {removeButton}
            </li>
          );
        }
        return (
          <li key={attachment.id}>
            <FileTile
              name={attachment.name}
              detail={fileDetail(attachment.name, attachment.size)}
              dimmed={uploading}
            >
              {uploading ? <UploadBar attachment={attachment} /> : null}
              {removeButton}
            </FileTile>
          </li>
        );
      })}
    </ul>
  );
}

/** Under the box while its uploads wait for the connection. */
const offlineFilesLine =
  "You are offline. Files are added once you are back; text still sends later.";

/** Under the box when a send that waited ended not queued and its text was not known to give back. */
export const notSentLine = "Your message was not sent, and Zeke could not give its text back.";

/** After `notSentLine`, only while the tray holds files: the send can end because the last went. */
export const filesStillHereSentence = "Its files are still here.";

/**
 * The lines about a box's files: what the last add left out (until
 * dismissed), that uploads wait for the connection, that a send waits for
 * its files, and that one which waited was not sent (`ComposerFiles`).
 */
export function FileLines({ files }: { files: ComposerFiles }) {
  return (
    <>
      {files.notice === null ? null : (
        <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]/5">
          <span role="alert" className="text-destructive">
            {files.notice}
          </span>
          <Button
            variant="link"
            className="h-5 px-0 py-0 text-[13px]/5"
            onClick={files.dismissNotice}
          >
            Dismiss
          </Button>
        </p>
      )}
      {files.notSent ? (
        <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]/5">
          <span role="alert" className="text-destructive">
            {notSentLine}
            {files.attachments.length > 0 ? <span> {filesStillHereSentence}</span> : null}
          </span>
          <Button
            variant="link"
            className="h-5 px-0 py-0 text-[13px]/5"
            onClick={files.dismissNotSent}
          >
            Dismiss
          </Button>
        </p>
      ) : null}
      {files.offline ? (
        <p role="status" className="text-[13px]/5 text-muted-foreground">
          {offlineFilesLine}
        </p>
      ) : null}
      {files.waitingText === null ? null : (
        <p role="status" className="text-[13px]/5 text-muted-foreground">
          Sending when the files are ready…
        </p>
      )}
    </>
  );
}
