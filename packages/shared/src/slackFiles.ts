import { maxFilesPerMessage, maxFileSize } from "./messageFileRules.ts";

/**
 * The files of messages that come from Slack, and of Zeke messages that go
 * to Slack, in a file that imports nothing, so the window reads the same
 * rules without bundling Effect.
 *
 * From Slack: a message from a linked Slack channel is written at once
 * with its text, and each of its Slack files is then either copied into
 * Zeke's own file store as one of the message's files (the server's file
 * copy, one bounded step at a time), or left in Slack and shown as a card
 * with "Open in Slack". A file stays in Slack when it is larger than
 * Zeke's {@link maxFileSize}, when Slack does not host it (a remote file:
 * its address is another service's), or when its bytes cannot be read
 * from Slack's file host. Until its copy lands, a file shows as a card
 * that says it is on its way.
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
 * {@link maxFileSize}; `not-hosted`, Slack does not hold its bytes for
 * Zeke to read (a remote file, a file Slack hides past a plan's limit);
 * `unreadable`, Slack's file host did not give its bytes after every try,
 * or gave other bytes than it said; `unlinked`, the channel stopped
 * syncing before it was copied.
 */
export const slackFileReasons = ["too-large", "not-hosted", "unreadable", "unlinked"] as const;

export type SlackFileReason = (typeof slackFileReasons)[number];

/** What a file card from Slack says under its name. */
export const slackFileStateWords = (state: SlackFileState): string =>
  state === "copying" ? "Copying from Slack…" : "In Slack";

/** Zeke's largest file, for the server's checks of a Slack file's size: {@link maxFileSize}. */
export const slackFileCopyMaxSize = maxFileSize;
