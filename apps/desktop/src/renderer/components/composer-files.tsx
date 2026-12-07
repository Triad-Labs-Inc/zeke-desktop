import type { DraftPlace } from "@zeke/shared";
import {
  ClockIcon,
  HardDriveIcon,
  ImageIcon,
  LoaderCircleIcon,
  PlusIcon,
  SendHorizontalIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { storagePoolFullParts, storagePoolNoticeSentence } from "@zeke/shared/storagePool";
import { canSeeStorage } from "@zeke/shared/workspacePermissions";
import {
  attachmentCountLine,
  attachmentLabel,
  blockedFilesLine,
  blockedFilesReason,
  percentOf,
  trayFileDetail,
} from "../lib/fileWords.ts";
import { OpenSettingsContext } from "../lib/openSettings.ts";
import { type AttachmentEncoded, useAttachmentActions } from "../lib/useAttachments.ts";
import type { ComposerFiles } from "../lib/useComposerFiles.ts";
import { useMainProcessView } from "../lib/useMainProcessView.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  getWorkspaceStorage,
  onWorkspaceStorageChanged,
  workspaceStorageOf,
} from "../lib/workspaceStorage.ts";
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
 * The files of a box, in the order attached, wrapping with a gap of 10,
 * under a line that counts them toward the message's limit and the
 * uploads a send would wait for ({@link attachmentCountLine}).
 *
 * - An image (one of the kinds a message shows) is a 64-pixel square tile
 *   of the small preview the window made of it (`imageUrls`), never the
 *   original, and an image icon until then, or for good when no preview
 *   can be made (too large a file, too many pixels, no readable header),
 *   on the card colour with a 1px hairline border.
 * - Any other file is a {@link FileTile} with where it stands
 *   ({@link trayFileDetail}: "Ready · 2.4 MB", "Uploading · 64%").
 * - While uploading, an item is dimmed with its bar along its bottom;
 *   waiting shows no bar but a clock (an image) or "Waiting" (a file),
 *   and the offline line under the box says why when it is the connection.
 * - Too large or failed, it is a file tile with the destructive outline
 *   and the problem: too large says its size and the limit, failed offers
 *   Try again (`canRetry`), except a file that needs adding again.
 * - Blocked (a program or a disk image) it is not in the tray: the notice
 *   under the box says so, and its Dismiss takes it out
 *   ({@link BlockedFilesNotice}).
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
  const shown = attachments.filter((attachment) => attachment.status !== "blocked");
  if (shown.length === 0) {
    return status;
  }
  const unfinished = attachments.filter(
    (attachment) => attachment.status === "uploading" || attachment.status === "waiting",
  ).length;
  return (
    <>
      {status}
      <p data-file-count="" className="px-3.5 pt-2 text-xs/4 text-muted-foreground">
        {attachmentCountLine(attachments.length, unfinished)}
      </p>
      <ul aria-label="Files to send" className="flex flex-wrap gap-2.5 px-3.5 pt-2 pb-1.5">
        {shown.map((attachment) => {
          const label = attachmentLabel(attachment);
          const remove = () => {
            focusText();
            return actions.remove(draft, attachment.id);
          };
          const uploading = attachment.status === "uploading";
          const removeButton = <RemoveButton name={attachment.name} onRemove={remove} />;
          if (attachment.status === "too-large" || attachment.status === "failed") {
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
                    className="flex size-16 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground"
                  >
                    <ImageIcon aria-hidden="true" className="size-5" />
                  </span>
                ) : (
                  <img
                    src={url}
                    alt={attachment.name}
                    title={attachment.name}
                    className="size-16 rounded-lg border border-border bg-card object-cover"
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
                      <ClockIcon aria-hidden="true" className="size-3" />
                      {trayFileDetail(attachment)}
                    </span>
                  ) : (
                    trayFileDetail(attachment)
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
 * as it first appears ("report.pdf: Upload failed."; a blocked file in
 * the words of its notice), several at once joined. A problem already
 * said is not said again on a re-render or a progress tick; one that
 * comes back after Try again is said again.
 */
function useProblemAnnouncement(attachments: ReadonlyArray<AttachmentEncoded>): string {
  const said = useRef(new Set<string>());
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const problems = attachments
      .filter((attachment) => attachment.problem !== null)
      .map((attachment) => ({
        key: `${attachment.id} ${attachment.problem}`,
        sentence:
          attachment.status === "blocked"
            ? `${blockedFilesLine([attachment.name])}. ${blockedFilesReason}.`
            : `${attachment.name}: ${attachment.problem}`,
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

const contactZekeAboutStorage = () => {
  window.zeke.contactZekeAboutStorage().catch((error: unknown) => {
    console.error("Could not open a mail to Zeke", error);
  });
};

/** A notice's action in words, such as Dismiss or Open settings, in the line's size. */
const noticeActionClass = "h-5 shrink-0 px-0 py-0 text-[13px]/5";

/**
 * Under the box while an upload was refused because the workspace's file
 * storage is full: "Fernhill has used its file storage. Delete old files
 * or ask an admin to contact Zeke.", the last words a link that asks the
 * main process to open a mail to Zeke (it names the one address). For an
 * owner or an admin (`openSettings`), Open settings goes to Settings ›
 * Messages, where they see the storage. Text still sends; the file waits,
 * failed, with Try again, and Send is off until it is removed.
 */
export function StorageFullLine({
  workspaceName,
  openSettings,
}: {
  workspaceName: string;
  openSettings: (() => void) | null;
}) {
  const parts = storagePoolFullParts(workspaceName);
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <p role="alert" className="text-[13px]/5 text-destructive">
        {parts.before}
        <button
          type="button"
          onClick={contactZekeAboutStorage}
          className="rounded-sm font-semibold underline decoration-1 underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {parts.link}
        </button>
        {parts.after}
      </p>
      {openSettings === null ? null : (
        <Button variant="link" className={noticeActionClass} onClick={openSettings}>
          Open settings
        </Button>
      )}
    </div>
  );
}

/**
 * A calm notice under the box: a 1px hairline card (never a coloured
 * stripe) with an icon, its words, and one action in words. `tone`
 * `problem` is the clay red of a refused file; `quiet` the card colour.
 */
function InlineNotice({
  tone,
  icon,
  title,
  detail,
  action,
}: {
  tone: "problem" | "quiet";
  icon: ReactNode;
  title: string;
  detail?: string;
  action: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]/5",
        tone === "problem" ? "border-destructive/35 bg-destructive/5" : "border-border bg-card",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex h-5 shrink-0 items-center [&_svg]:size-4",
          tone === "problem" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {icon}
      </span>
      <p className="min-w-0 flex-1 wrap-anywhere">
        <span className="font-medium">{title}</span>
        {detail === undefined ? null : <span className="text-muted-foreground"> · {detail}</span>}
      </p>
      {action}
    </div>
  );
}

/**
 * Under the box while it holds files refused as programs or disk images
 * (`blocked`: by name before the upload, or by the bytes the server
 * sniffed): "setup.exe couldn't be attached · Executable files and disk
 * images are blocked for workspace safety", and Dismiss, which takes them
 * all out, so Send is on again, and gives the focus back to the box's
 * text. The tray's status region has said it already: the notice adds no
 * second announcement.
 */
function BlockedFilesNotice({ files, focusText }: { files: ComposerFiles; focusText: () => void }) {
  const actions = useAttachmentActions();
  const blocked = files.attachments.filter((attachment) => attachment.status === "blocked");
  if (blocked.length === 0) {
    return null;
  }
  const dismiss = () => {
    focusText();
    return Promise.all(blocked.map((attachment) => actions.remove(files.place, attachment.id)));
  };
  return (
    <InlineNotice
      tone="problem"
      icon={<ShieldAlertIcon />}
      title={blockedFilesLine(blocked.map((attachment) => attachment.name))}
      detail={blockedFilesReason}
      action={
        <Button variant="link" className={noticeActionClass} onClick={dismiss}>
          Dismiss
        </Button>
      }
    />
  );
}

/**
 * Under the box for owners and admins while it holds files: follows only
 * the workspace storage view the main process already holds (never asks
 * the server) and shows a calm notice linking to Settings › Messages once
 * the pool reaches the warning threshold. Mounted only when the person
 * may see storage and the tray is non-empty.
 */
function WorkspaceStorageNotice({
  entry,
  openSettings,
}: {
  entry: AccountWorkspace;
  openSettings: () => void;
}) {
  const { view } = useMainProcessView(
    "workspace storage",
    getWorkspaceStorage,
    onWorkspaceStorageChanged,
  );
  const storage = workspaceStorageOf(view, entry.accountId, entry.workspace.id)?.storage ?? null;
  const sentence =
    storage === null ? null : storagePoolNoticeSentence(storage.usedBytes, storage.limitBytes);
  if (sentence === null) {
    return null;
  }
  return (
    <InlineNotice
      tone="quiet"
      icon={<HardDriveIcon />}
      title={sentence}
      action={
        <Button variant="link" className={noticeActionClass} onClick={openSettings}>
          Open settings
        </Button>
      }
    />
  );
}

/** Under the box when a send that waited ended not queued and its text was not known to give back. */
export const notSentLine = "Your message was not sent, and Zeke could not give its text back.";

/** After `notSentLine`, only while the tray holds files: the send can end because the last went. */
export const filesStillHereSentence = "Its files are still here.";

/**
 * The lines about a box's files: files refused as programs
 * ({@link BlockedFilesNotice}), what the last add left out (until
 * dismissed), that the workspace's file storage is full, or for owners
 * and admins almost full ({@link WorkspaceStorageNotice}, only while the
 * box holds files), that uploads wait for the connection, that a send
 * waits for its files, and that one which waited was not sent
 * (`ComposerFiles`).
 */
export function FileLines({
  files,
  entry,
  focusText,
}: {
  files: ComposerFiles;
  entry: AccountWorkspace;
  focusText: () => void;
}) {
  const open = useContext(OpenSettingsContext);
  const openSettings =
    canSeeStorage(entry.workspace.role) && open !== null ? () => open("messages") : null;
  return (
    <>
      <BlockedFilesNotice files={files} focusText={focusText} />
      {files.storageFull ? (
        <StorageFullLine workspaceName={entry.workspace.name} openSettings={openSettings} />
      ) : files.attachments.length > 0 && openSettings !== null ? (
        <WorkspaceStorageNotice entry={entry} openSettings={openSettings} />
      ) : null}
      {files.notice === null ? null : (
        <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]/5">
          <span role="alert" className="text-destructive">
            {files.notice}
          </span>
          <Button variant="link" className={noticeActionClass} onClick={files.dismissNotice}>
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
          <Button variant="link" className={noticeActionClass} onClick={files.dismissNotSent}>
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

/**
 * The bottom row's Send: a paper plane, a spinner while a send is out,
 * off while the box cannot send. While a send waits for its files to
 * finish uploading (`waitingForFiles`), it reads "Uploading…" and stays
 * off until the main process says how the send ended.
 */
export function SendButton({
  sending,
  waitingForFiles,
  disabled,
  onSend,
}: {
  sending: boolean;
  waitingForFiles: boolean;
  disabled: boolean;
  onSend: () => unknown;
}) {
  if (waitingForFiles) {
    return (
      <Button variant="send" className="h-7 px-2.5 data-disabled:text-muted-foreground" disabled>
        <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
        Uploading…
      </Button>
    );
  }
  return (
    <Button
      variant="send"
      size="icon-row"
      aria-label="Send"
      // The spinner while a send is out is darker than the pale icon of an empty box.
      className={cn(sending && "data-disabled:text-muted-foreground")}
      disabled={disabled}
      pendingAnnouncement="Sending"
      onClick={onSend}
    >
      {sending ? (
        <LoaderCircleIcon aria-hidden="true" className="animate-spin" />
      ) : (
        <SendHorizontalIcon aria-hidden="true" strokeWidth={2} />
      )}
    </Button>
  );
}
