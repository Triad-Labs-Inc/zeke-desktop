import type {
  MessageFilePlaceView,
  MessageFilesViewEncoded,
  MessagesViewEncoded,
  SlackFilePlaceView,
} from "@zeke/shared";
import { fileKinds, type FileKind, maxImageSide } from "@zeke/shared/messageFileRules";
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
    const [id, name, size, kind, width, height, hasPreview] = entry as ReadonlyArray<unknown>;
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
    files.push({ id, name, size, kind, width, height, hasPreview });
  }
  return files;
};

/**
 * Whether `file` shows as a picture: one of the image kinds the server
 * detected from its bytes. Every other file (an SVG or an HTML page too,
 * whatever its name says) is a card that downloads.
 */
export const isShownAsImage = (file: MessageFileValues): boolean => file.kind !== null;

/** A message's files split as they show: its pictures first, then its cards, each in order. */
export const splitFiles = (files: ReadonlyArray<MessageFileValues>) => ({
  images: files.filter(isShownAsImage),
  others: files.filter((file) => !isShownAsImage(file)),
});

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

/** The largest box one picture of a message shows in. */
export const singleImageMax = { width: 360, height: 280 } as const;

/** The box of a picture whose size the server did not say. */
export const unknownImageBox = { width: 320, height: 200 } as const;

/** One of several pictures of a message: a tile, cover-cropped. */
export const imageTile = { width: 150, height: 110 } as const;

/** Whether `side` can be a real image's width or height: a whole number from 1 to `maxImageSide`. */
const isImageSide = (side: number) => Number.isInteger(side) && side >= 1 && side <= maxImageSide;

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

/** No side of a single picture's box is narrower than this, however thin the picture. */
const smallestSide = 40;

/**
 * The box a message's only picture shows in, from its size: its own shape
 * within {@link singleImageMax}, never larger than it is, so the row has
 * its height before the picture loads and nothing jumps; a picture of no
 * known size gets {@link unknownImageBox}. A very thin picture is
 * cropped to a box no side of which is under 40 pixels. The size is the
 * uploader's claim, never read from the bytes: whatever it says, the box
 * stays within {@link singleImageMax}, and a size that is not a real
 * image's (0, not a whole number, past `maxImageSide`) gets the unknown
 * box.
 */
export const singleImageBox = (
  width: number | null,
  height: number | null,
): { readonly width: number; readonly height: number } => {
  if (width === null || height === null || !isImageSide(width) || !isImageSide(height)) {
    return unknownImageBox;
  }
  const scale = Math.min(singleImageMax.width / width, singleImageMax.height / height, 1);
  return {
    width: Math.max(smallestSide, Math.round(width * scale)),
    height: Math.max(smallestSide, Math.round(height * scale)),
  };
};

/** The gap between a message's tiles and cards, and above its files. */
export const filesGap = 6;

/** A file card's height. */
export const fileCardHeight = 56;

/** The widest a message's column is (`max-w-[720px]` in `message-rows.tsx`). */
export const filesColumnMaxWidth = 720;

/** What a row takes from its list's width before its column: its padding (24 on each side), the avatar's 32 and the gap's 12. */
export const rowChromeWidth = 92;

/** The column of a list `listWidth` wide, never past {@link filesColumnMaxWidth}. */
export const filesColumnWidth = (listWidth: number) =>
  Math.max(0, Math.min(filesColumnMaxWidth, listWidth - rowChromeWidth));

/** How many tiles fit in a row of a column `width` wide: at least one. */
export const tilesPerRow = (width: number) =>
  Math.max(1, Math.floor((width + filesGap) / (imageTile.width + filesGap)));

/**
 * The height a message's only picture takes in a column `width` wide: its
 * box ({@link singleImageBox}), scaled down whole, its shape kept, when
 * the column is narrower than the box.
 */
export const singleImageHeight = (
  box: { readonly width: number; readonly height: number },
  width: number,
): number => (box.width <= width ? box.height : Math.round((box.height * width) / box.width));

/**
 * The height a message's files take under its text in a column `width`
 * wide, gap above included, for the row's estimate
 * (`contain-intrinsic-size`): its one picture's box (scaled down whole in
 * a narrow column), or its tiles' rows (as many per row as fit), then its
 * cards. 0 for none.
 */
export const filesHeightOf = (files: ReadonlyArray<MessageFileValues>, width: number): number => {
  if (files.length === 0) {
    return 0;
  }
  const { images, others } = splitFiles(files);
  const parts: Array<number> = [];
  if (images.length === 1) {
    parts.push(singleImageHeight(singleImageBox(images[0]!.width, images[0]!.height), width));
  } else if (images.length > 1) {
    const rows = Math.ceil(images.length / tilesPerRow(width));
    parts.push(rows * imageTile.height + (rows - 1) * filesGap);
  }
  if (others.length > 0) {
    parts.push(others.length * fileCardHeight + (others.length - 1) * filesGap);
  }
  return parts.reduce((sum, part) => sum + filesGap + part, 0);
};

/**
 * One Slack file of a message from Slack that is not among its files, as
 * `SlackFileView` holds it: a card after the message's own files, on its
 * way into Zeke (`copying`) or left in Slack (`in-slack`). The row never
 * carries its Slack address: `opensInSlack` (the view's `link` is not
 * `null`) says whether the card offers "Open in Slack", which names the
 * message and the `position`. `downloadable` says its card's press
 * downloads it through the server.
 */
export interface SlackFileValues {
  readonly position: number;
  readonly name: string;
  readonly size: number | null;
  readonly state: SlackFileState;
  readonly opensInSlack: boolean;
  readonly downloadable: boolean;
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
    const [position, name, size, state, opensInSlack, downloadable] =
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
    files.push({ position, name, size, state, opensInSlack, downloadable });
  }
  return files;
};

/**
 * The line under a Slack file's name: its size when Slack said one, then
 * where it is ("12 MB · In Slack", "Copying from Slack…").
 */
export const slackFileDetail = (file: Pick<SlackFileValues, "size" | "state">): string => {
  const words = slackFileStateWords(file.state);
  return file.size !== null && Number.isFinite(file.size) && file.size >= 0
    ? `${formatFileSize(file.size)} · ${words}`
    : words;
};

/**
 * The height `count` Slack file cards take under a message's text and
 * files, gap above included, for the row's estimate: one card each, as
 * {@link filesHeightOf} counts a message's own cards. 0 for none.
 */
export const slackFilesHeightOf = (count: number): number =>
  count === 0 ? 0 : filesGap + count * fileCardHeight + (count - 1) * filesGap;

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

/** What it says once such a download failed, or found the file gone. */
export const downloadFailedWords = (name: string, gone: boolean) =>
  gone ? `${name} is no longer available.` : `${name} could not be downloaded.`;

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
 * The line under the large view's name: "Ada Lovelace in #general ·
 * today at 10:12 · 2 of 3", with "N of M" only for a message of more than
 * one picture.
 */
export const largeViewLine = (input: {
  readonly authorName: string;
  readonly placeName: string;
  readonly sentAt: string;
  readonly index: number;
  readonly count: number;
  readonly now: Date;
}): string => {
  const when = dayAndTime(input.sentAt, input.now);
  // Mid-sentence, "Today" and "Yesterday" read in lower case.
  const inSentence = /^(Today|Yesterday) /.test(when)
    ? when[0]!.toLowerCase() + when.slice(1)
    : when;
  const parts = [`${input.authorName} in ${input.placeName}`, inSentence];
  if (input.count > 1) {
    parts.push(`${input.index + 1} of ${input.count}`);
  }
  return parts.join(" · ");
};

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
