import type {
  MessageFilePlaceView,
  MessageFilesViewEncoded,
  MessagesViewEncoded,
  PdfUnopenableReason,
  SlackFilePlaceView,
} from "@zeke/shared";
import {
  fileKinds,
  type FileKind,
  isMediaKind,
  maxMediaDurationMillis,
  maxPdfPages,
  type MediaFamily,
  type MediaKind,
  mediaFamilyOf,
  pdfOpensInReader,
} from "@zeke/shared/messageFileRules";
import { largeViewMaxPixels, previewSourceOf } from "@zeke/shared/messageFileUrls";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { type SlackFileState, slackFileStates, slackFileStateWords } from "@zeke/shared/slackFiles";
import { dayAndTime } from "./messageGroups.ts";

/**
 * A message's files as the window carries them to a row: one plain string,
 * so a memoised row can take it as a prop and compare it by value, as it
 * takes its mentions (`mentionsKeyOf` in `mentions.ts`), and read back in
 * the row. Plain values only, never bytes. Also the pure rules of how a
 * saved message lays its files out (`message-files.tsx` draws them).
 */

/** One file of a message, as `MessageFileView` holds it. */
export interface MessageFileValues {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
  /** A video, a sound or a PDF: its kind and what its uploader's app read of it. */
  readonly media?: MessageFileMediaValues | null | undefined;
}

/** A media file's kind, length and pages, as `MessageFileMediaView` holds them. */
export interface MessageFileMediaValues {
  readonly kind: MediaKind;
  readonly durationMillis: number | null;
  readonly pages: number | null;
}

/** `files` as one string, `null` for none: the JSON of their values in order. */
export const filesKeyOf = (files: ReadonlyArray<MessageFileValues> | undefined): string | null =>
  files === undefined || files.length === 0
    ? null
    : JSON.stringify(
        files.map((file) => [
          file.id,
          file.name,
          file.size,
          file.kind,
          file.width,
          file.height,
          file.hasPreview,
          file.media?.kind ?? null,
          file.media?.durationMillis ?? null,
          file.media?.pages ?? null,
        ]),
      );

const isKind = (value: unknown): value is FileKind | null =>
  value === null || (fileKinds as ReadonlyArray<unknown>).includes(value);

const isSide = (value: unknown): value is number | null =>
  value === null || typeof value === "number";

/** {@link filesKeyOf}'s string read back; none for `null` or a string that does not read. */
export const filesOfKey = (key: string | null): ReadonlyArray<MessageFileValues> => {
  if (key === null) {
    return [];
  }
  const value: unknown = JSON.parse(key);
  if (!Array.isArray(value)) {
    return [];
  }
  const files: Array<MessageFileValues> = [];
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      return [];
    }
    const [id, name, size, kind, width, height, hasPreview, mediaKind, duration, pages] =
      entry as ReadonlyArray<unknown>;
    if (
      typeof id !== "string" ||
      typeof name !== "string" ||
      typeof size !== "number" ||
      !isKind(kind) ||
      !isSide(width) ||
      !isSide(height) ||
      typeof hasPreview !== "boolean"
    ) {
      return [];
    }
    const media = isMediaKind(mediaKind)
      ? {
          kind: mediaKind,
          durationMillis: countUpTo(duration, maxMediaDurationMillis),
          pages: countUpTo(pages, maxPdfPages),
        }
      : null;
    files.push({
      id,
      name,
      size,
      kind,
      width,
      height,
      hasPreview,
      ...(media === null ? {} : { media }),
    });
  }
  return files;
};

/** A whole number from 1 to `max`, else `null`. */
const countUpTo = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max ? value : null;

/**
 * Whether `file` shows as a picture: one of the image kinds the server
 * detected from its bytes. Every other file (an SVG or an HTML page too,
 * whatever its name says) is a card that downloads, or plays.
 */
export const isShownAsImage = (file: MessageFileValues): boolean => file.kind !== null;

/** The media family of `file` (`video`, `audio`, `pdf`), or `null` for a picture or any other file. */
export const mediaFamilyOfFile = (file: MessageFileValues): MediaFamily | null =>
  file.kind === null ? mediaFamilyOf(file.media?.kind ?? null) : null;

/**
 * How one file of a message shows: a picture's tile, a video's tile, a
 * PDF's tile (its first page, that opens the reader), a sound's row (a
 * card's size, that plays), or a card (every other file: a download). A
 * file shows as media only when a read by position said its `media`. A
 * PDF too large for the reader to hold (`pdfOpensInReader`) is a card.
 */
export type FileShape = "image" | "video" | "pdf" | "audio" | "card";

export const shapeOf = (file: MessageFileValues): FileShape => {
  if (isShownAsImage(file)) {
    return "image";
  }
  const family = mediaFamilyOfFile(file);
  return family === "video"
    ? "video"
    : family === "audio"
      ? "audio"
      : family === "pdf" && pdfOpensInReader(file.size)
        ? "pdf"
        : "card";
};

/** Whether `file` shows as a tile: a picture, a video or a PDF. */
const isTile = (file: MessageFileValues) => {
  const shape = shapeOf(file);
  return shape === "image" || shape === "video" || shape === "pdf";
};

/**
 * A message's files split as they show: its tiles first (pictures, videos
 * and PDFs, in the message's order, in one wrapping row), then its rows
 * (sounds and cards, stacked in the message's order); `images` is its pictures alone, in order,
 * for the large view, which shows only pictures.
 */
export const splitFiles = (files: ReadonlyArray<MessageFileValues>) => ({
  tiles: files.filter(isTile),
  images: files.filter(isShownAsImage),
  others: files.filter((file) => !isTile(file)),
});

/**
 * The name of a message's list of tiles, by what it holds: "Pictures",
 * "Pictures and videos", "Videos and PDFs", "Pictures, videos and PDFs".
 */
export const tilesLabel = (tiles: ReadonlyArray<MessageFileValues>): string => {
  const shapes = new Set(tiles.map(shapeOf));
  const words = [
    shapes.has("image") ? "pictures" : null,
    shapes.has("video") ? "videos" : null,
    shapes.has("pdf") ? "PDFs" : null,
  ].filter((word) => word !== null);
  const sentence =
    words.length <= 1
      ? (words[0] ?? "pictures")
      : `${words.slice(0, -1).join(", ")} and ${words.at(-1)!}`;
  return sentence[0]!.toUpperCase() + sentence.slice(1);
};

/**
 * Whether `file` may move: an animated GIF (a GIF is the one image kind
 * the window shows that can be animated in practice). With reduced motion
 * on, its tile shows only its preview, a still, and the large view opens
 * on that still with Play.
 */
export const mayAnimate = (file: Pick<MessageFileValues, "kind">): boolean => file.kind === "gif";

/**
 * Where a tile's picture comes from (`previewSourceOf`), with reduced
 * motion (`stillOnly`) never the whole picture of one that may animate:
 * its preview, a still, or a placeholder for one with none.
 */
export const tileSourceOf = (
  file: MessageFileValues,
  stillOnly: boolean,
): "preview" | "image" | "none" => {
  const source = previewSourceOf(file);
  return stillOnly && source === "image" && mayAnimate(file) ? "none" : source;
};

/** The largest picture, in bytes, the large view loads whole: 50 MiB. */
export const largeViewMaxBytes = 50 * 1024 * 1024;

/**
 * Whether the large view shows `file`'s preview only, never loading the
 * whole picture: past {@link largeViewMaxBytes}, or a size the uploader
 * said past `largeViewMaxPixels`. That saves asking for what would be
 * refused; the bound itself is the main process's, which reads the
 * image's own header before it hands the window a byte and refuses one
 * that says no size or a larger one (`wholeImageMaxPixels`, then
 * `FileState.wholeRefused`). A header that lies about the real decode
 * stays the browser's to survive, within those bytes (a GIF has a size
 * only once its first frame fits the screen it states: `gifSize`).
 */
export const isTooLargeToShow = (file: Pick<MessageFileValues, "size" | "width" | "height">) =>
  file.size > largeViewMaxBytes ||
  (file.width !== null && file.height !== null && file.width * file.height > largeViewMaxPixels);

/**
 * One Slack file of a message from Slack that is not among its files, as
 * `SlackFileView` holds it: a card after the message's own files, on its
 * way into Zeke (`copying`) or left in Slack (`in-slack`). The row never
 * carries its Slack address: `opensInSlack` (the view's `link` is not
 * `null`) says whether the card offers "Open in Slack", which names the
 * message and the `position`. `downloadable` says its card's press
 * downloads it through the server. `reason` is why it stays in Slack, as
 * the server said (only by position); none when it did not say.
 */
export interface SlackFileValues {
  readonly position: number;
  readonly name: string;
  readonly size: number | null;
  readonly state: SlackFileState;
  readonly opensInSlack: boolean;
  readonly downloadable: boolean;
  readonly reason?: string | undefined;
}

/** A message's Slack files as one string, `null` for none, as {@link filesKeyOf} writes its files. */
export const slackFilesKeyOf = (
  files:
    | ReadonlyArray<Omit<SlackFileValues, "opensInSlack"> & { readonly link: string | null }>
    | undefined,
): string | null =>
  files === undefined || files.length === 0
    ? null
    : JSON.stringify(
        files.map((file) => [
          file.position,
          file.name,
          file.size,
          file.state,
          file.link !== null,
          file.downloadable,
          file.reason ?? null,
        ]),
      );

const isSlackFileState = (value: unknown): value is SlackFileState =>
  (slackFileStates as ReadonlyArray<unknown>).includes(value);

/** {@link slackFilesKeyOf}'s string read back; none for `null` or a string that does not read. */
export const slackFilesOfKey = (key: string | null): ReadonlyArray<SlackFileValues> => {
  if (key === null) {
    return [];
  }
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  const files: Array<SlackFileValues> = [];
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      return [];
    }
    const [position, name, size, state, opensInSlack, downloadable, reason] =
      entry as ReadonlyArray<unknown>;
    if (
      typeof position !== "number" ||
      typeof name !== "string" ||
      !(size === null || typeof size === "number") ||
      !isSlackFileState(state) ||
      typeof opensInSlack !== "boolean" ||
      typeof downloadable !== "boolean"
    ) {
      return [];
    }
    files.push({
      position,
      name,
      size,
      state,
      opensInSlack,
      downloadable,
      // A string written before the reason has none.
      ...(typeof reason === "string" ? { reason } : {}),
    });
  }
  return files;
};

/**
 * The line under a Slack file's name: its size when Slack said one, then
 * where it is and, left in Slack, why when the server said a reason the
 * card words ("12 MB · In Slack", "1.4 GB · in Slack, over 1 GB",
 * "Copying from Slack…").
 */
export const slackFileDetail = (
  file: Pick<SlackFileValues, "size" | "state" | "reason">,
): string => {
  const words = slackFileStateWords(file.state, file.reason);
  return file.size !== null && Number.isFinite(file.size) && file.size >= 0
    ? `${formatFileSize(file.size)} · ${words}`
    : words;
};

/**
 * The line under a Slack file left in Slack that the server streams from
 * Slack on a press (`downloadable`): its size when Slack said one, then
 * that it streams on demand, after why it stays in Slack when the server
 * said a reason the card words ("300 MB · Streams on demand from Slack",
 * "1.4 GB · in Slack, over 1 GB · streams on demand").
 */
export const slackStreamedFileDetail = (file: Pick<SlackFileValues, "size" | "reason">): string => {
  const where = slackFileStateWords("in-slack", file.reason);
  const words =
    where === slackFileStateWords("in-slack")
      ? "Streams on demand from Slack"
      : `${where} · streams on demand`;
  return file.size !== null && Number.isFinite(file.size) && file.size >= 0
    ? `${formatFileSize(file.size)} · ${words}`
    : words;
};

/**
 * The line under a message copied into a conversation's shared history
 * whose files did not come along: "1 file was not carried over.", "3
 * files were not carried over."
 */
export const filesNotCarriedOverWords = (count: number): string =>
  count === 1 ? "1 file was not carried over." : `${count} files were not carried over.`;

/** The height of that line, for the row's estimate: 18, and 2 above it. */
export const filesNotCarriedOverHeight = 20;

export type FileDownloadEncoded = MessageFilesViewEncoded["downloads"][number];

export type SlackFileDownloadEncoded = MessageFilesViewEncoded["slackDownloads"][number];

/**
 * The key a Slack file left in Slack has in the files store, where a file
 * has its id: never a UUID, so never a file's.
 */
export const slackFileStateKey = (messageId: string, position: number) =>
  `slack ${messageId} ${position}`;

/** The ids `downloadSlackFile` takes for the Slack file at `position` of a message. */
export const slackFilePlaceOf = (
  place: MessagePlace,
  messageId: string,
  position: number,
): SlackFilePlaceView => ({
  accountId: place.accountId,
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  messageId,
  position,
});

/** The channel on screen, as a list of messages hands it to its files. */
export interface MessagePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  /** "#general", or a conversation's title (`placeName`). */
  readonly placeName: string;
  /** The thread whose panel the list is, by its parent's id; `null` for the main list. */
  readonly threadId: string | null;
}

/** What the window knows of one file beyond its message. */
export interface FileState {
  /** The server no longer has it for the person: "This file is no longer available." */
  readonly unavailable: boolean;
  /**
   * Its tile's picture (the `preview` rendition) waits for the
   * connection. A large view that failed never sets it: the viewer has a
   * failed state of its own.
   */
  readonly waiting: boolean;
  /** Grows when this file's pictures that waited should load again. */
  readonly attempt: number;
  /** This run's download of it, if any. */
  readonly download: FileDownloadEncoded | undefined;
  /** For a Slack file's key ({@link slackFileStateKey}): this run's download of it, if any. */
  readonly slackDownload: SlackFileDownloadEncoded | undefined;
  /**
   * The main process refused its tile's picture for what the picture's own
   * header says (`refused`, `preview`): the tile is a placeholder, and
   * nothing asks again.
   */
  readonly tileRefused: boolean;
  /**
   * The main process refused its whole picture for the large view
   * (`refused`, `image`): the large view says it is too large to show.
   */
  readonly wholeRefused: boolean;
  /**
   * Its video or sound would not play though the main process served it
   * whole (`unplayable`): a card that says so and downloads, for the run.
   */
  readonly unplayable: boolean;
  /**
   * The reader could not open its PDF though the main process handed it
   * the bytes whole (`unopenable`), and why: a card that says so and
   * downloads, for the run; `null` while nothing says so.
   */
  readonly unopenable: PdfUnopenableReason | null;
}

const isFile =
  (accountId: string, fileId: string) =>
  (entry: { readonly accountId: string; readonly fileId: string }) =>
    entry.accountId === accountId && entry.fileId === fileId;

/** What `view` says of the file `fileId` read through `accountId`. */
export const fileStateOf = (
  view: MessageFilesViewEncoded | undefined,
  accountId: string,
  fileId: string,
): FileState => {
  const matches = isFile(accountId, fileId);
  return {
    unavailable: view?.unavailable.some(matches) ?? false,
    waiting:
      view?.waiting.some((entry) => matches(entry) && entry.rendition === "preview") ?? false,
    attempt: view?.attempts.find(matches)?.attempt ?? 0,
    download: view?.downloads.find(matches),
    slackDownload: view?.slackDownloads.find(
      (entry) =>
        entry.accountId === accountId &&
        slackFileStateKey(entry.messageId, entry.position) === fileId,
    ),
    tileRefused:
      view?.refused.some((entry) => matches(entry) && entry.rendition === "preview") ?? false,
    wholeRefused:
      view?.refused.some((entry) => matches(entry) && entry.rendition === "image") ?? false,
    unplayable: view?.unplayable.some(matches) ?? false,
    unopenable: view?.unopenable.find(matches)?.reason ?? null,
  };
};

/** How far a download has got, as a message file's and a Slack file's both say it. */
type DownloadProgress = {
  readonly status: string;
  readonly received: number;
  readonly size: number;
  readonly savedName?: string | undefined;
  /** A Slack file's alone: the wait Slack asked for. */
  readonly retryAfterSeconds?: number | undefined;
};

/** Whether two states of one download, of a message file or a Slack file, say the same. */
const sameDownload = (left: DownloadProgress | undefined, right: DownloadProgress | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.status === right.status &&
    left.received === right.received &&
    left.size === right.size &&
    left.savedName === right.savedName &&
    left.retryAfterSeconds === right.retryAfterSeconds);

/** Whether two states of one file say the same. */
export const sameFileState = (left: FileState, right: FileState): boolean =>
  left.unavailable === right.unavailable &&
  left.waiting === right.waiting &&
  left.attempt === right.attempt &&
  left.tileRefused === right.tileRefused &&
  left.wholeRefused === right.wholeRefused &&
  left.unplayable === right.unplayable &&
  left.unopenable === right.unopenable &&
  sameDownload(left.download, right.download) &&
  sameDownload(left.slackDownload, right.slackDownload);

/** The ids `messageFileUrl` and `downloadMessageFile` take for a file of a message. */
export const filePlaceOf = (
  place: MessagePlace,
  messageId: string,
  fileId: string,
): MessageFilePlaceView => ({
  accountId: place.accountId,
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  messageId,
  fileId,
});

/** The sentence a file the server no longer has shows, on its tile, card or in the large view. */
export const fileGoneSentence = "This file is no longer available.";

/** What the large view says when the whole picture did not load. */
export const pictureNotLoadedSentence = "This picture could not be loaded.";

/** What the large view says of a picture it will not load whole (`isTooLargeToShow`). */
export const pictureTooLargeSentence = "This picture is too large to show. Download it instead.";

/** What a list's polite region says once a download its card started is saved. */
export const downloadDoneWords = (name: string) => `${name} downloaded.`;

/** A file card's line while its download is on its way: "Downloading… 40%". */
export const downloadingLine = (percent: number) => `Downloading… ${percent}%`;

/** A file card's line once its download failed, its press trying again. */
export const downloadFailedLine = "Download failed. Try again";

/** The name of a card's press once its download failed. */
export const downloadAgainLabel = (name: string) => `Try again: download ${name}`;

/** The name of the button that shows a saved copy in Finder. */
export const showInFinderLabel = (savedName: string) => `Show in Finder: ${savedName}`;

/** What it says once such a download failed, or found the file gone. */
export const downloadFailedWords = (name: string, gone: boolean) =>
  gone ? `${name} is no longer available.` : `${name} could not be downloaded.`;

/**
 * The line under a PDF's name on its tile: "PDF · 3 pages · 412 KB", with
 * no pages part when its uploader's app read none.
 */
export const pdfDetail = (pages: number | null, size: number): string =>
  pages === null
    ? `PDF · ${formatFileSize(size)}`
    : `PDF · ${pages === 1 ? "1 page" : `${pages.toLocaleString("en-US")} pages`} · ${formatFileSize(size)}`;

/** The line of a PDF's card once the reader could not open it: "PDF · 1.1 MB · locked with a password". */
export const pdfUnopenableDetail = (reason: PdfUnopenableReason, size: number): string =>
  `PDF · ${formatFileSize(size)} · ${reason === "locked" ? "locked with a password" : "can't open this here"}`;

/** What the reader says when the PDF's bytes could not be read, above its Try again. */
export const pdfNotLoadedSentence = "This PDF could not be loaded.";

/** The reader's "Page 2 of 3", which screen readers hear for its page switcher. */
export const pdfPageWords = (page: number, count: number) =>
  `Page ${page.toLocaleString("en-US")} of ${count.toLocaleString("en-US")}`;

/** The reader's page switcher as it shows: "2 / 14". */
export const pdfPageReadout = (page: number, count: number) =>
  `${page.toLocaleString("en-US")} / ${count.toLocaleString("en-US")}`;

/** What a picture's tile says when it did not load, above its Try again. */
export const tileNotLoadedSentence = "Could not load.";

/**
 * The address a picture's `<img>` loads: `base` as it is for a first
 * load, then with `?attempt=` once a load failed, so each try is a new
 * address and the `<img>` asks again.
 */
export const pictureAddress = (base: string, failedOnce: boolean, attempt: number): string =>
  failedOnce ? `${base}?attempt=${attempt}` : base;

/**
 * Where a message's file comes from, as a viewer's top bar says it:
 * "Ada Lovelace in #general · today at 10:12".
 */
export const fileOriginLine = (input: {
  readonly authorName: string;
  readonly placeName: string;
  readonly sentAt: string;
  readonly now: Date;
}): string => {
  const when = dayAndTime(input.sentAt, input.now);
  // Mid-sentence, "Today" and "Yesterday" read in lower case.
  const inSentence = /^(Today|Yesterday) /.test(when)
    ? when[0]!.toLowerCase() + when.slice(1)
    : when;
  return `${input.authorName} in ${input.placeName} · ${inSentence}`;
};

/**
 * The line under the large view's name: "Ada Lovelace in #general ·
 * today at 10:12 · 1920 × 1080 · 412 KB", its size in pixels only when
 * the uploader's app said one.
 */
export const largeViewLine = (input: {
  readonly authorName: string;
  readonly placeName: string;
  readonly sentAt: string;
  readonly now: Date;
  readonly file: Pick<MessageFileValues, "width" | "height" | "size">;
}): string => {
  const { width, height, size } = input.file;
  const pixels = width !== null && height !== null ? ` · ${width} × ${height}` : "";
  return `${fileOriginLine(input)}${pixels} · ${formatFileSize(size)}`;
};

/** Which picture of its message the large view shows, over its filmstrip: "2 of 4 images in message". */
export const largeViewCountWords = (index: number, count: number): string =>
  `${index + 1} of ${count} images in message`;

/**
 * Whether the large view of `messageId`'s pictures, opened from the list
 * at `place`, must close because the message is no longer on screen: no
 * channel on screen, another channel or account (a notification's click,
 * a sign-out), the thread it was opened from closed or another one open,
 * the message dropped as deleted (`droppedIds`), or shown deleted or with
 * no files. A message merely missing from its list for a moment (a page
 * that replaced the run, a thread loading again) keeps it open, as an
 * edit box stays (`droppedIds` says why); `undefined` (no view yet) too.
 */
export const isLargeViewGone = (
  view: MessagesViewEncoded | undefined,
  place: MessagePlace,
  messageId: string,
): boolean => {
  if (view === undefined) {
    return false;
  }
  const channel = view.channel;
  if (
    channel === null ||
    channel.accountId !== place.accountId ||
    channel.workspaceId !== place.workspaceId ||
    channel.channelId !== place.channelId ||
    (channel.droppedIds?.includes(messageId) ?? false)
  ) {
    return true;
  }
  let shown: ReadonlyArray<MessagesListedEncoded>;
  if (place.threadId === null) {
    shown = channel.messages;
  } else {
    const thread = channel.thread;
    if (thread === null || thread.parentMessageId !== place.threadId) {
      return true;
    }
    shown = thread.parent === null ? thread.replies : [thread.parent, ...thread.replies];
  }
  const message = shown.find((candidate) => candidate.id === messageId);
  return message !== undefined && (message.deleted || (message.files ?? []).length === 0);
};

type MessagesListedEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

/**
 * The picture the large view shows when it asked for `index`: that one,
 * or when its file is no longer available (`unavailable[i]`), the next
 * one that is, going on from the last to the first; `null` when none is
 * left, and the view closes.
 */
export const shownPictureIndex = (
  index: number,
  unavailable: ReadonlyArray<boolean>,
): number | null => {
  const count = unavailable.length;
  for (let step = 0; step < count; step += 1) {
    const candidate = (((index + step) % count) + count) % count;
    if (!unavailable[candidate]) {
      return candidate;
    }
  }
  return null;
};
