import { maxFileSizeWords } from "./fileSizes.ts";
import { maxFilesPerMessage } from "./messageFileRules.ts";

/**
 * The files of messages that come from Slack, and of Zeke messages that go
 * to Slack, in a file with no Effect import (only `messageFileRules.ts`),
 * so the window reads the same rules without bundling Effect.
 *
 * From Slack: a message from a linked Slack channel is written at once
 * with its text, and each of its Slack files is then either copied into
 * Zeke's own file store as one of the message's files (the server's file
 * copy, one bounded step at a time), or left in Slack and shown as a card
 * with "Open in Slack". A file stays in Slack when it is larger than
 * Zeke's `maxFileSize`, when it is a program or an installer (its name or
 * its first bytes: `isBlockedFileName`, `detectExecutable`), when the
 * workspace's file storage is full (`storagePool.ts`), when Slack
 * does not host it (a remote file: its address is another service's), or
 * when its bytes cannot be read from Slack's file host. Until its copy lands, a file shows as a card
 * that says it is on its way. One left in Slack too large to copy, or
 * whose copy failed, can still be downloaded through Zeke's server, which
 * streams it from Slack and keeps nothing (`slackFileDownloadReasons`).
 *
 * To Slack: a Zeke message's files are uploaded as its author with
 * Slack's upload steps (`files.getUploadURLExternal`, then the bytes, then
 * `files.completeUploadExternal`); Slack's own limits and a workspace's
 * file rules may refuse one, which the author sees as "Not sent to Slack"
 * (`file-refused` in `slackNotSent.ts`).
 */

/**
 * The most Slack files one message carries into Zeke: Zeke's own limit of
 * files a message, so each copied file keeps its place among them. A
 * Slack message with more keeps the rest in Slack (Slack itself shares at
 * most ten files a message).
 */
export const slackFilesPerMessage = maxFilesPerMessage;

/**
 * The hosts Slack serves a hosted file's bytes from, as its file guide
 * shows them (`url_private`, `url_private_download` and the `thumb_*`
 * addresses, https://docs.slack.dev/messaging/working-with-files): the
 * server sends a token only to these, over `https`, and follows a
 * redirect only to them.
 */
export const slackFileHosts: ReadonlySet<string> = new Set(["files.slack.com"]);

/** Whether `address` is an `https` address of one of {@link slackFileHosts}, with no credentials or port. */
export const isSlackFileAddress = (address: string): boolean => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    slackFileHosts.has(url.hostname)
  );
};

/** The longest Slack address of a file kept for "Open in Slack". */
export const slackFileLinkMaxLength = 2000;

/**
 * `address` when it opens Slack (`https:`, on `slack.com` or one of its
 * subdomains, as a file's `permalink` is), else `null`: a file card's
 * "Open in Slack" opens Slack and nothing else, whatever Slack's answer
 * held.
 */
export const slackFileLinkOf = (address: string): string | null => {
  try {
    const url = new URL(address);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      (host === "slack.com" || host.endsWith(".slack.com")) &&
      url.href.length <= slackFileLinkMaxLength
      ? url.href
      : null;
  } catch {
    return null;
  }
};

/**
 * How a Slack file that is not one of the message's Zeke files shows:
 * `copying` while the server's copy has still to land, `in-slack` when it
 * stays in Slack.
 */
export const slackFileStates = ["copying", "in-slack"] as const;

export type SlackFileState = (typeof slackFileStates)[number];

/**
 * Why a Slack file stays in Slack: `too-large`, past Zeke's
 * `maxFileSize`; `blocked`, a program or an installer, by its name or its
 * first bytes, which Zeke never takes; `not-hosted`, Slack does not hold its bytes for
 * Zeke to read (a remote file, a file Slack hides past a plan's limit);
 * `unreadable`, Slack's file host did not give its bytes after every try,
 * or gave other bytes than it said; `unlinked`, the channel stopped
 * syncing before it was copied; `pool-full`, the workspace's file storage
 * could not take it when its copy would have started (`storagePool.ts`).
 */
export const slackFileReasons = [
  "too-large",
  "blocked",
  "not-hosted",
  "unreadable",
  "unlinked",
  "pool-full",
] as const;

export type SlackFileReason = (typeof slackFileReasons)[number];

/**
 * The reasons a file left in Slack may still be downloaded through Zeke's
 * server (`GET …/messages/<id>/slack-files/<position>/download`): one too
 * large to copy, one the workspace's full storage left in Slack, and one
 * whose copy failed. Slack still hosts its bytes,
 * so the server streams them from Slack's file host to the person and
 * keeps nothing. A remote file (`not-hosted`) has no bytes on Slack, one
 * of a link that stopped syncing (`unlinked`) has no reader to ask, and a
 * program (`blocked`) is never handed out through Zeke: only "Open in
 * Slack".
 */
export const slackFileDownloadReasons = [
  "too-large",
  "pool-full",
  "unreadable",
] as const satisfies ReadonlyArray<SlackFileReason>;

/** Whether a Slack file left in Slack for `reason` may be downloaded through Zeke. */
export const isSlackFileDownloadReason = (reason: SlackFileReason | null): boolean =>
  reason !== null && (slackFileDownloadReasons as ReadonlyArray<SlackFileReason>).includes(reason);

/**
 * What the server says, and the window shows, when nobody connected to
 * Slack can reach a file left in Slack any more (it was deleted or
 * unshared there, or every connected account lost it).
 */
export const slackFileUnreachableSentence =
  "Nobody connected to Slack can reach this file any more.";

/**
 * What the server says, and the window shows, when the person started too
 * many downloads of Slack files in a minute, or one already on its way
 * (`DownloadingTooFast`).
 */
export const downloadingTooFastSentence = "You are downloading too fast. Try again in a moment.";

/** What the server says when Slack asked Zeke to wait before reading the file again. */
export const slackFileTryLaterSentence = "Slack asked Zeke to wait.";

/**
 * What the window says then, with the wait the server answered
 * (`retryAfterSeconds`), rounded up to whole minutes, or hours past one:
 * "Slack asked Zeke to wait. Try again in 3 minutes." With no wait known,
 * "Try again later."
 */
export const slackFileTryLaterWords = (retryAfterSeconds: number | undefined): string => {
  if (retryAfterSeconds === undefined || !Number.isFinite(retryAfterSeconds)) {
    return `${slackFileTryLaterSentence} Try again later.`;
  }
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  if (minutes < 60) {
    return `${slackFileTryLaterSentence} Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
  }
  const hours = Math.ceil(minutes / 60);
  return `${slackFileTryLaterSentence} Try again in ${hours === 1 ? "an hour" : `${hours} hours`}.`;
};

/**
 * The server path of the download of the Slack file at `position` of a
 * message from Slack: `GET` streams its bytes from Slack, as an
 * attachment, with no body to send.
 */
export const messageSlackFileDownloadPath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  position: number,
) =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/slack-files/${position}/download`;

/**
 * Why a file left in Slack stays there, in the card's words after "in
 * Slack, ", for the reasons that say something to the person; any other
 * reason, a reason this app does not know included, says only "In Slack".
 */
const slackFileReasonWords: Readonly<Record<string, string>> = {
  "too-large": `over ${maxFileSizeWords}`,
  blocked: "programs aren't copied",
  "pool-full": "storage is full",
};

/**
 * What a file card from Slack says under its name: "Copying from Slack…"
 * on its way, and left in Slack "In Slack", or with a reason the server
 * gave (`reason`, only by position) "in Slack, over 1 GB", "in Slack,
 * programs aren't copied", "in Slack, storage is full".
 */
export const slackFileStateWords = (state: SlackFileState, reason?: string): string => {
  if (state === "copying") {
    return "Copying from Slack…";
  }
  // Own keys only: a reason read loosely could be any string ("toString").
  return reason !== undefined && Object.hasOwn(slackFileReasonWords, reason)
    ? `in Slack, ${slackFileReasonWords[reason]}`
    : "In Slack";
};
