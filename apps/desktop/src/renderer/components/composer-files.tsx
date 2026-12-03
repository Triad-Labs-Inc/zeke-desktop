import type { DraftPlace } from "@zeke/shared";
import { ClockIcon, ImageIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { storagePoolFullSentence } from "@zeke/shared/storagePool";
import { attachmentLabel, fileDetail, percentOf } from "../lib/fileWords.ts";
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

/** An upload's bar, 4 high, along the bottom edge of a tray item, in its rounded corners. */
function UploadBar({ attachment }: { attachment: AttachmentEncoded }) {
  const percent = percentOf(attachment.uploadedBytes, attachment.size);
  return (
    <Progress
      tone="overlay"
      aria-label={`Uploading ${attachment.name}`}
      value={percent}
      max={100}
      getValueLabel={() => `${percent}%`}
      className="absolute inset-x-0 bottom-0 w-auto overflow-hidden rounded-b-lg"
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
 *   waiting shows no bar but a clock (an image) or "Waiting" (a file),
 *   and the offline line under the box says why when it is the connection.
 * - Too large or failed, it is a file tile with the destructive outline
 *   and the problem: too large says its size and the limit, failed offers
 *   Try again (`canRetry`), except a file that needs adding again.
 *
 * Each has a remove button at its top right, named for its file, and is
 * named for its file and where it stands (`attachmentLabel`: "report.pdf,
 * uploading 40%"). Each problem is said once, through the tray's one
 * polite status region ({@link useProblemAnnouncement}), never on a
 * progress tick. `focusText` gives the focus back to the box's text once a
 * removed item's button is gone.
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
  const announcement = useProblemAnnouncement(attachments);
  // The region stays mounted while the box is, so a problem that comes
  // with the tray itself (a file too large) is said too.
  const status = (
    <p aria-live="polite" aria-atomic="true" data-file-problems="" className="sr-only">
      {announcement}
    </p>
  );
  if (attachments.length === 0) {
    return status;
  }
  return (
    <>
      {status}
      <ul aria-label="Files to send" className="flex flex-wrap gap-2.5 px-3.5 pt-2 pb-1.5">
        {attachments.map((attachment) => {
          const label = attachmentLabel(attachment);
          const remove = () => {
            focusText();
            return actions.remove(draft, attachment.id);
          };
          const uploading = attachment.status === "uploading";
          const removeButton = <RemoveButton name={attachment.name} onRemove={remove} />;
          if (
            attachment.status === "too-large" ||
            attachment.status === "blocked" ||
            attachment.status === "failed"
          ) {
            return (
              <li key={attachment.id} aria-label={label}>
                <FileTile
                  name={attachment.name}
                  problem
                  size={attachment.status === "failed" ? "default" : "refused"}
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
              <li key={attachment.id} aria-label={label} className="relative size-16 shrink-0">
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
                {attachment.status === "waiting" ? (
                  <span
                    aria-hidden="true"
                    title="Waiting"
                    className="absolute bottom-1 left-1 flex size-5 items-center justify-center rounded-full bg-background/85 text-muted-foreground"
                  >
                    <ClockIcon className="size-3" />
                  </span>
                ) : null}
                {removeButton}
              </li>
            );
          }
          return (
            <li key={attachment.id} aria-label={label}>
              <FileTile
                name={attachment.name}
                detail={
                  attachment.status === "waiting" ? (
                    <span className="inline-flex items-center gap-1">
                      {fileDetail(attachment.name, attachment.size)} ·
                      <ClockIcon aria-hidden="true" className="size-3" />
                      Waiting
                    </span>
                  ) : (
                    fileDetail(attachment.name, attachment.size)
                  )
                }
                dimmed={uploading}
              >
                {uploading ? <UploadBar attachment={attachment} /> : null}
                {removeButton}
              </FileTile>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/**
 * What the tray's status region says: each attachment's problem, once,
 * as it first appears ("report.pdf: Upload failed."), several at once
 * joined. A problem already said is not said again on a re-render or a
 * progress tick; one that comes back after Try again is said again.
 */
function useProblemAnnouncement(attachments: ReadonlyArray<AttachmentEncoded>): string {
  const said = useRef(new Set<string>());
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const problems = attachments
      .filter((attachment) => attachment.problem !== null)
      .map((attachment) => ({
        key: `${attachment.id} ${attachment.problem}`,
        sentence: `${attachment.name}: ${attachment.problem}`,
      }));
    const fresh = problems.filter((problem) => !said.current.has(problem.key));
    // Forget what is gone, so a problem that comes back is said again.
    said.current = new Set(problems.map((problem) => problem.key));
    if (fresh.length > 0) {
      setAnnouncement(fresh.map((problem) => problem.sentence).join(" "));
    }
  }, [attachments]);
  return announcement;
}

/** Under the box while its uploads wait for the connection. */
const offlineFilesLine =
  "You are offline. Files are added once you are back; text still sends later.";

/** The words of "contact Zeke" in the storage-full line, which is its link. */
const contactZekeWords = "contact Zeke";

const contactZekeAboutStorage = () => {
  window.zeke.contactZekeAboutStorage().catch((error: unknown) => {
    console.error("Could not open a mail to Zeke", error);
  });
};

/**
 * Under the box while an upload was refused because the workspace's file
 * storage is full: "Fernhill has used its file storage. Delete old files
 * or ask an admin to contact Zeke.", the last words a link that asks the
 * main process to open a mail to Zeke (it names the one address). Text
 * still sends; the file waits, failed, with Try again, and Send is off
 * until it is removed.
 */
export function StorageFullLine({ workspaceName }: { workspaceName: string }) {
  const sentence = storagePoolFullSentence(workspaceName);
  const at = sentence.lastIndexOf(contactZekeWords);
  return (
    <p role="alert" className="text-[13px]/5 text-destructive">
      {at < 0 ? (
        sentence
      ) : (
        <>
          {sentence.slice(0, at)}
          <button
            type="button"
            onClick={contactZekeAboutStorage}
            className="rounded-sm font-semibold underline decoration-1 underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {contactZekeWords}
          </button>
          {sentence.slice(at + contactZekeWords.length)}
        </>
      )}
    </p>
  );
}

/** Under the box when a send that waited ended not queued and its text was not known to give back. */
export const notSentLine = "Your message was not sent, and Zeke could not give its text back.";

/** After `notSentLine`, only while the tray holds files: the send can end because the last went. */
export const filesStillHereSentence = "Its files are still here.";

/**
 * The lines about a box's files: what the last add left out (until
 * dismissed), that the workspace's file storage is full, that uploads
 * wait for the connection, that a send waits for its files, and that one
 * which waited was not sent (`ComposerFiles`).
 */
export function FileLines({
  files,
  workspaceName,
}: {
  files: ComposerFiles;
  workspaceName: string;
}) {
  return (
    <>
      {files.storageFull ? <StorageFullLine workspaceName={workspaceName} /> : null}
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
