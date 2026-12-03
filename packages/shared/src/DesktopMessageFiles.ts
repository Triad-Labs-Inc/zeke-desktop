import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { AccountId } from "./DesktopAccounts.ts";
import { FileId } from "./MessageFiles.ts";
import { MessageId } from "./Messages.ts";
import { fileRenditions } from "./messageFileUrls.ts";
import { slackFilesPerMessage } from "./slackFiles.ts";
import { WorkspaceId } from "./Workspaces.ts";

/**
 * The files of saved messages as the desktop window shows them: what the
 * main process knows of each file beyond the message (whether it is gone,
 * whether its picture waits for the connection, how its download goes),
 * and what the window may ask. The pictures themselves reach the window
 * through `messageFileUrl` (`messageFileUrls.ts`): the window never holds
 * a token, a server address or a path.
 *
 * This view is apart from the messages' view, so a download's progress
 * redraws only the file tiles and cards that read it, never the message
 * rows. A file is named by its account and its id: the same file id can
 * be readable through one account and not another.
 */

/** One file, by the account that reads it. */
export const FileOfAccount = Schema.Struct({
  accountId: AccountId,
  fileId: FileId,
});

export type FileOfAccount = typeof FileOfAccount.Type;

/** The ids that name one file of one message, as `messageFileUrl` takes them. */
export const MessageFilePlaceView = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
  channelId: ChannelId,
  messageId: MessageId,
  fileId: FileId,
});

export type MessageFilePlaceView = typeof MessageFilePlaceView.Type;

/**
 * Where a file's download stands.
 *
 * - `downloading`: on its way to the Downloads folder; `received` of
 *   `size` bytes so far. Another press does nothing.
 * - `done`: saved in the Downloads folder and shown in Finder; Show in
 *   Finder (`showDownloadedFile`) shows it again, and another press saves
 *   another copy.
 * - `failed`: it stopped (no connection, the disk); nothing is left under
 *   its name. Another press is Try again.
 * - `gone`: the server no longer has the file for the person: the card
 *   says "This file is no longer available."
 */
export const FileDownloadStatus = Schema.Literals(["downloading", "done", "failed", "gone"]);

export type FileDownloadStatus = typeof FileDownloadStatus.Type;

/** One download of this run. */
export const FileDownloadView = Schema.Struct({
  accountId: AccountId,
  fileId: FileId,
  status: FileDownloadStatus,
  /** The bytes written so far: 0 to `size`. */
  received: Schema.Int,
  size: Schema.Int,
  /**
   * For `done`: the name the latest copy was saved under in the Downloads
   * folder ("report (1).pdf" when "report.pdf" was taken), the one Show in
   * Finder shows. A name only, never a path.
   */
  savedName: Schema.optionalKey(Schema.String),
});

export type FileDownloadView = typeof FileDownloadView.Type;

/**
 * The ids that name one Slack file left in Slack of a message from Slack,
 * by its place among the Slack message's files (`SlackFileView.position`),
 * for its card's Download (`downloadSlackFile`).
 */
export const SlackFilePlaceView = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
  channelId: ChannelId,
  messageId: MessageId,
  position: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(slackFilesPerMessage - 1),
  ),
});

export type SlackFilePlaceView = typeof SlackFilePlaceView.Type;

/**
 * Where the download of a Slack file left in Slack stands: as a file's
 * ({@link FileDownloadStatus}), and also
 *
 * - `unreachable`: nobody connected to Slack can reach it any more; the
 *   card says so and offers nothing.
 * - `too-fast`: the person started too many downloads in a minute, or
 *   this one is already on its way from another of their apps; another
 *   press tries again.
 * - `later`: Slack asked Zeke to wait (`retryAfterSeconds`, how long);
 *   another press tries again.
 */
export const SlackFileDownloadStatus = Schema.Literals([
  "downloading",
  "done",
  "failed",
  "unreachable",
  "later",
  "too-fast",
  "gone",
]);

export type SlackFileDownloadStatus = typeof SlackFileDownloadStatus.Type;

/** One download of a Slack file this run, by its account, message and position. */
export const SlackFileDownloadView = Schema.Struct({
  accountId: AccountId,
  messageId: MessageId,
  position: Schema.Int,
  status: SlackFileDownloadStatus,
  /** The bytes written so far: 0 to `size`. */
  received: Schema.Int,
  /** The bytes the server said it sends; 0 until known. */
  size: Schema.Int,
  /** For `done`: the name the latest copy was saved under, as for a file's. */
  savedName: Schema.optionalKey(Schema.String),
  /** For `later`: the seconds the server said to wait, for the card's words. */
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export type SlackFileDownloadView = typeof SlackFileDownloadView.Type;

/**
 * Why the window's reader could not open a PDF, as pdf.js said it of the
 * bytes: `locked` with a password, or `broken` (not a PDF it can read).
 */
export const pdfUnopenableReasons = ["locked", "broken"] as const;

export type PdfUnopenableReason = (typeof pdfUnopenableReasons)[number];

/**
 * What the main process knows of the files of saved messages.
 *
 * - `unavailable`: files the server answered it no longer has for the
 *   person (their message deleted, the file removed), this run: a tile or
 *   card says "This file is no longer available." and loads nothing.
 * - `waiting`: pictures that could not be loaded for want of the
 *   connection, each for its rendition: a tile (`preview`) shows a
 *   placeholder with Try again (`retryMessageFile`); the large view
 *   (`image`) has its own failed state, and its tile is left alone. Each
 *   loads again by itself once the server answers the account again, when
 *   it leaves this list and its file's attempt grows.
 * - `attempts`: per file, how often its pictures that waited should load
 *   again (none listed is 0); the window adds it to the address
 *   (`?attempt=<n>`) of a picture that failed, so the `<img>` asks again.
 *   Per file, so a retry renders that file's tile alone.
 * - `downloads`: this run's downloads (see {@link FileDownloadStatus}).
 * - `slackDownloads`: this run's downloads of Slack files left in Slack
 *   (see {@link SlackFileDownloadStatus}).
 * - `refused`: pictures the main process will not hand the window this
 *   run, for what their own header says (no size, or one past the
 *   rendition's bound, `wholeImageMaxPixels`; a preview past the most a
 *   preview may have): nothing asks for them again. A tile's (`preview`)
 *   shows a placeholder; the large view's (`image`) says the picture is
 *   too large to show, with Download.
 * - `unplayable`: videos and sounds whose play failed though the main
 *   process served their bytes whole (`mediaPlayFailed`), this run: the
 *   window shows each as a card that says it can't be played here.
 * - `unopenable`: PDFs the window's reader could not open though the main
 *   process handed it their bytes whole (`pdfOpenFailed`), this run, and
 *   why ({@link PdfUnopenableReason}). The
 *   window shows each as a card that says so and downloads.
 */
export const MessageFilesView = Schema.Struct({
  unavailable: Schema.Array(FileOfAccount),
  waiting: Schema.Array(
    Schema.Struct({
      accountId: AccountId,
      fileId: FileId,
      rendition: Schema.Literals(fileRenditions),
    }),
  ),
  attempts: Schema.Array(
    Schema.Struct({
      accountId: AccountId,
      fileId: FileId,
      attempt: Schema.Int,
    }),
  ),
  downloads: Schema.Array(FileDownloadView),
  slackDownloads: Schema.Array(SlackFileDownloadView),
  refused: Schema.Array(
    Schema.Struct({
      accountId: AccountId,
      fileId: FileId,
      rendition: Schema.Literals(fileRenditions),
    }),
  ),
  unplayable: Schema.Array(FileOfAccount),
  unopenable: Schema.Array(
    Schema.Struct({
      accountId: AccountId,
      fileId: FileId,
      reason: Schema.Literals(pdfUnopenableReasons),
    }),
  ),
});

export type MessageFilesView = typeof MessageFilesView.Type;
export type MessageFilesViewEncoded = typeof MessageFilesView.Encoded;
