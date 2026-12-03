import type {
  FileDownloadStatus,
  FileRendition,
  MessageFilesView,
  PdfUnopenableReason,
  SlackFileDownloadStatus,
} from "@zeke/shared";
import type { ImageSize } from "@zeke/shared/imageSizes";
import { cleanFileName } from "@zeke/shared/messageFileRules";

/**
 * The rules of the files of saved messages in the main process, as plain
 * values and pure functions: what it remembers of each file this run,
 * the view the window gets, and how a download is named. `MessageFiles.ts`
 * does the work.
 *
 * - A file the server answered `FileNotFound` (or a workspace or channel
 *   the person can no longer read) is `unavailable` for the rest of the
 *   run: nothing asks for it again, and the window says "This file is no
 *   longer available." A file is named by its account and its id.
 * - A picture that could not load for want of the connection (no
 *   connection, a timeout, a 5xx, a 401 while the account is checked
 *   again) is `waiting`, for that rendition alone: a large view that
 *   failed never marks the file's tile, which may well show its saved
 *   preview. It loads again once the server answers the account again
 *   (`Messages.followReachable`), no sooner than {@link fileRetryPause}
 *   after it failed, or at the person's Try again, and its file's attempt
 *   grows (per file, so the window renders that file's tile alone). So a
 *   server that fails one route while it answers others is asked again at
 *   most once per pause, never in a loop.
 * - A picture refused for what its own header says (no size, or one past
 *   its bound: {@link isDrawablePreview}, `wholeImageMaxPixels`) is `refused`
 *   for that rendition for the rest of the run: nothing asks for it
 *   again, and nothing is logged for it, since a retry would read the
 *   same bytes. A tile shows a placeholder, the large view says the
 *   picture is too large to show.
 * - A video or a sound whose play failed in the window after the main
 *   process served its bytes whole (the server answered the range asked,
 *   of the kind the message says, and the stream was not cut) is
 *   `unplayable` for the rest of the run: Chromium could not decode it, so
 *   the window shows it as a card that says so and downloads. A play that
 *   failed for want of the connection (no session, a failed read, a
 *   stream cut short) marks nothing: the tile shows its poster again.
 * - A PDF the window's reader could not open after the main process
 *   handed it the file's bytes whole (of the size and kind the message
 *   says) is `unopenable` for the rest of the run, `locked` with a
 *   password or `broken`: the same bytes would fail again, so the window
 *   shows it as a card that says so and downloads. A read that failed for
 *   want of the connection marks nothing: the reader says so, with Try
 *   again.
 * - A download is one per file at a time; its progress reaches the window
 *   at most every {@link downloadProgressInterval}.
 * - A Slack file left in Slack is downloaded the same way, named by its
 *   account, its message and its place among the Slack message's files
 *   (it has no file id), one at a time each. Its status says too when
 *   nobody connected to Slack can reach it (`unreachable`) and when Slack
 *   asked to wait (`later`, which a press tries again).
 */

/** The shortest wait before a picture that failed for the connection loads again by itself. */
export const fileRetryPause = 10_000;

/** How many previews are fetched from the server at once, over the whole app. */
export const previewFetchesAtOnce = 4;

/** How many whole images stream from the server to the window at once, over the whole app. */
export const wholeImagesAtOnce = 4;

/** How often, at most, a download's progress is sent to the window, in milliseconds. */
export const downloadProgressInterval = 100;

/**
 * How long a download, or a picture's body, may go without a byte before
 * it counts as failed for the connection.
 */
export const bodyStallMillis = 60_000;

/** How long a preview's whole body may take, once its headers came. */
export const previewBodyTimeout = "30 seconds";

/**
 * The most pixels a preview's own header may say for it to reach the
 * window: 16 megapixels (4,096 by 4,096), far past any preview an app
 * makes for a 360-by-280 box. The server checks a preview only by its
 * first bytes and size, so a preview of 256 KiB could still decode to
 * gigabytes; one past this, or with no header that says a size, is
 * refused before the window's `<img>` decodes it.
 */
export const previewMaxPixels = 16 * 1024 * 1024;

/** Whether a preview whose header says `size` may reach the window: see {@link previewMaxPixels}. */
export const isDrawablePreview = (size: ImageSize | null): boolean =>
  size !== null && size.width * size.height <= previewMaxPixels;

/** A file of an account, as the maps below key it. */
export const fileKeyOf = (accountId: string, fileId: string) => `${accountId} ${fileId}`;

/** The account of a key {@link fileKeyOf} made. */
export const accountOfFileKey = (key: string) => key.slice(0, key.indexOf(" "));

/** One download of this run. */
export interface Download {
  readonly accountId: string;
  readonly fileId: string;
  readonly status: FileDownloadStatus;
  readonly received: number;
  readonly size: number;
  /** For `done`: the latest copy's name in the Downloads folder, the one Show in Finder shows. */
  readonly savedName?: string;
}

/** A Slack file of a message from Slack, as the maps below key it. */
export const slackDownloadKeyOf = (accountId: string, messageId: string, position: number) =>
  `${accountId} ${messageId} ${position}`;

/** One download of a Slack file left in Slack this run. */
export interface SlackDownload {
  readonly accountId: string;
  readonly messageId: string;
  readonly position: number;
  readonly status: SlackFileDownloadStatus;
  readonly received: number;
  /** The bytes the server said it sends; 0 until known. */
  readonly size: number;
  readonly savedName?: string;
  /** For `later`: the seconds the server said to wait. */
  readonly retryAfterSeconds?: number;
}

/** A picture of a file refused for what its own header says, for one rendition. */
export interface Refused {
  readonly accountId: string;
  readonly fileId: string;
  readonly rendition: FileRendition;
}

/** A picture (one rendition of a file) that waits for the connection, since `since` (milliseconds). */
export interface Waiting {
  readonly accountId: string;
  readonly fileId: string;
  readonly rendition: FileRendition;
  readonly since: number;
}

/** How often a file's pictures that waited were loaded again. */
export interface Attempt {
  readonly accountId: string;
  readonly fileId: string;
  readonly attempt: number;
}

export interface FilesState {
  /** By {@link fileKeyOf}. */
  readonly unavailable: ReadonlyMap<
    string,
    { readonly accountId: string; readonly fileId: string }
  >;
  /** By {@link renditionKeyOf}. */
  readonly waiting: ReadonlyMap<string, Waiting>;
  /** By {@link fileKeyOf}; a file not here is at attempt 0. */
  readonly attempts: ReadonlyMap<string, Attempt>;
  /** By {@link fileKeyOf}. */
  readonly downloads: ReadonlyMap<string, Download>;
  /** By {@link slackDownloadKeyOf}. */
  readonly slackDownloads: ReadonlyMap<string, SlackDownload>;
  /** By {@link renditionKeyOf}. */
  readonly refused: ReadonlyMap<string, Refused>;
  /** By {@link fileKeyOf}. */
  readonly unplayable: ReadonlyMap<string, { readonly accountId: string; readonly fileId: string }>;
  /** By {@link fileKeyOf}. */
  readonly unopenable: ReadonlyMap<string, Unopenable>;
}

/** A PDF the window's reader could not open though its bytes were handed whole, and why. */
export interface Unopenable {
  readonly accountId: string;
  readonly fileId: string;
  readonly reason: PdfUnopenableReason;
}

export const noFiles: FilesState = {
  unavailable: new Map(),
  waiting: new Map(),
  attempts: new Map(),
  downloads: new Map(),
  slackDownloads: new Map(),
  refused: new Map(),
  unplayable: new Map(),
  unopenable: new Map(),
};

/** A rendition of a file of an account, as `FilesState.refused` and `waiting` key it. */
export const renditionKeyOf = (accountId: string, fileId: string, rendition: FileRendition) =>
  `${fileKeyOf(accountId, fileId)} ${rendition}`;

/** The view the window gets. */
export const filesViewOf = (state: FilesState): MessageFilesView => ({
  unavailable: [...state.unavailable.values()],
  waiting: [...state.waiting.values()].map(({ accountId, fileId, rendition }) => ({
    accountId,
    fileId,
    rendition,
  })),
  attempts: [...state.attempts.values()],
  downloads: [...state.downloads.values()],
  slackDownloads: [...state.slackDownloads.values()],
  refused: [...state.refused.values()],
  unplayable: [...state.unplayable.values()],
  unopenable: [...state.unopenable.values()],
});

/**
 * The `rendition` of the file was refused for what its own header says:
 * never asked for again this run, and that rendition waits no more.
 */
export const withRefused = (state: FilesState, refused: Refused): FilesState => {
  const key = renditionKeyOf(refused.accountId, refused.fileId, refused.rendition);
  if (state.refused.has(key)) {
    return state;
  }
  const waiting = new Map(state.waiting);
  waiting.delete(key);
  return { ...state, refused: new Map(state.refused).set(key, refused), waiting };
};

/** The file is gone for the account: never asked for again this run. */
export const withUnavailable = (
  state: FilesState,
  accountId: string,
  fileId: string,
): FilesState => {
  const key = fileKeyOf(accountId, fileId);
  if (state.unavailable.has(key)) {
    return state;
  }
  const waiting = new Map(
    [...state.waiting].filter(
      ([, entry]) => entry.accountId !== accountId || entry.fileId !== fileId,
    ),
  );
  return {
    ...state,
    unavailable: new Map(state.unavailable).set(key, { accountId, fileId }),
    waiting,
  };
};

/** The file's video or sound could not be played though its bytes were served: a card for the run. */
export const withUnplayable = (
  state: FilesState,
  accountId: string,
  fileId: string,
): FilesState => {
  const key = fileKeyOf(accountId, fileId);
  return state.unplayable.has(key)
    ? state
    : { ...state, unplayable: new Map(state.unplayable).set(key, { accountId, fileId }) };
};

/** The file's PDF could not be opened though its bytes were handed whole: a card for the run. */
export const withUnopenable = (state: FilesState, unopenable: Unopenable): FilesState => {
  const key = fileKeyOf(unopenable.accountId, unopenable.fileId);
  return state.unopenable.get(key)?.reason === unopenable.reason
    ? state
    : { ...state, unopenable: new Map(state.unopenable).set(key, unopenable) };
};

/** The file's `rendition` failed for the connection at `now`. */
export const withWaiting = (
  state: FilesState,
  accountId: string,
  fileId: string,
  rendition: FileRendition,
  now: number,
): FilesState => {
  const key = renditionKeyOf(accountId, fileId, rendition);
  if (state.waiting.has(key) || state.unavailable.has(fileKeyOf(accountId, fileId))) {
    return state;
  }
  return {
    ...state,
    waiting: new Map(state.waiting).set(key, { accountId, fileId, rendition, since: now }),
  };
};

/** The file's `rendition` loaded: it no longer waits. */
export const withLoaded = (
  state: FilesState,
  accountId: string,
  fileId: string,
  rendition: FileRendition,
): FilesState => {
  const key = renditionKeyOf(accountId, fileId, rendition);
  if (!state.waiting.has(key)) {
    return state;
  }
  const waiting = new Map(state.waiting);
  waiting.delete(key);
  return { ...state, waiting };
};

/**
 * The waiting pictures `isRetried` names load again: they leave `waiting`
 * and the attempt of each of their files grows, once per file. The very
 * same state when none does.
 */
export const withRetried = (
  state: FilesState,
  isRetried: (entry: Waiting) => boolean,
): FilesState => {
  const waiting = new Map(state.waiting);
  const attempts = new Map(state.attempts);
  const files = new Map<string, { readonly accountId: string; readonly fileId: string }>();
  for (const [key, entry] of state.waiting) {
    if (isRetried(entry)) {
      waiting.delete(key);
      files.set(fileKeyOf(entry.accountId, entry.fileId), entry);
    }
  }
  if (files.size === 0) {
    return state;
  }
  for (const [key, { accountId, fileId }] of files) {
    attempts.set(key, { accountId, fileId, attempt: (attempts.get(key)?.attempt ?? 0) + 1 });
  }
  return { ...state, waiting, attempts };
};

/** The download of a file, set or replaced. */
export const withDownload = (state: FilesState, download: Download): FilesState => ({
  ...state,
  downloads: new Map(state.downloads).set(fileKeyOf(download.accountId, download.fileId), download),
});

/** The download of a Slack file, set or replaced. */
export const withSlackDownload = (state: FilesState, download: SlackDownload): FilesState => ({
  ...state,
  slackDownloads: new Map(state.slackDownloads).set(
    slackDownloadKeyOf(download.accountId, download.messageId, download.position),
    download,
  ),
});

/** Everything about the accounts `isDropped` names is forgotten: signed out or removed. */
export const withoutAccounts = (
  state: FilesState,
  isDropped: (accountId: string) => boolean,
): FilesState => {
  const keep = <V extends { readonly accountId: string }>(map: ReadonlyMap<string, V>) =>
    new Map([...map].filter(([, value]) => !isDropped(value.accountId)));
  const next = {
    ...state,
    unavailable: keep(state.unavailable),
    waiting: keep(state.waiting),
    attempts: keep(state.attempts),
    downloads: keep(state.downloads),
    slackDownloads: keep(state.slackDownloads),
    refused: keep(state.refused),
    unplayable: keep(state.unplayable),
    unopenable: keep(state.unopenable),
  };
  return next.unavailable.size === state.unavailable.size &&
    next.waiting.size === state.waiting.size &&
    next.attempts.size === state.attempts.size &&
    next.downloads.size === state.downloads.size &&
    next.slackDownloads.size === state.slackDownloads.size &&
    next.refused.size === state.refused.size &&
    next.unplayable.size === state.unplayable.size &&
    next.unopenable.size === state.unopenable.size
    ? state
    : next;
};

/**
 * Characters a download's name never keeps: the path separators (and `:`,
 * which Finder shows as `/`), the C0 and C1 controls and DEL, the line and
 * paragraph separators, the text direction controls (the Arabic letter
 * mark too), which could make a name read as another
 * (`photo<RLO>gpj.exe`), and the invisible zero-width characters and byte
 * order mark, which could hide in one.
 */
const unsafeNameCharacters =
  // oxlint-disable-next-line no-control-regex -- matching controls is the point
  /[/\\:\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** Names Windows keeps for devices, refused there whatever their extension. */
const reservedNames = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** The most UTF-8 bytes a download's name holds, leaving room for " (999)" under 255. */
export const downloadNameMaxBytes = 200;

/** The name a download gets when nothing of the server's name is left. */
export const fallbackDownloadName = "download";

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** `text` cut to at most `maxBytes` UTF-8 bytes, never inside a character. */
const cutToBytes = (text: string, maxBytes: number) => {
  let cut = "";
  for (const character of text) {
    if (utf8Length(cut + character) > maxBytes) {
      break;
    }
    cut += character;
  }
  return cut;
};

/** The name's extension (".pdf"), when it has a short one after a name. */
const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  return extension.length <= 16 ? extension : "";
};

/**
 * The name a download is saved under, from the file's name as the server
 * holds it, which is never trusted as a path. The shared `cleanFileName`
 * first, as an uploading app does: only the base name (`../../x` is `x`),
 * no direction or zero-width characters, one plain space for each run of
 * whitespace. Then the save step's own rules, for a name an older or
 * another app sent: what separators and controls remain (and `:`) become
 * `_`, spaces and dots at either end go (no hidden file, no `..`), a
 * device name of Windows gets a `_` before it, and the name is cut to
 * {@link downloadNameMaxBytes} bytes keeping its extension. An empty
 * result is {@link fallbackDownloadName}. The extension is kept as it is
 * and trusted for nothing: a download is never opened, only shown in
 * Finder, quarantined, and saved under a name no file has
 * ({@link numberedName}).
 */
export const safeDownloadName = (name: string): string => {
  const cleaned = cleanFileName(name)
    .replace(unsafeNameCharacters, "_")
    .replace(/^[\s.]+/u, "")
    .replace(/[\s.]+$/u, "");
  const named = reservedNames.test(cleaned) ? `_${cleaned}` : cleaned;
  if (named.length === 0) {
    return fallbackDownloadName;
  }
  if (utf8Length(named) <= downloadNameMaxBytes) {
    return named;
  }
  const extension = extensionOf(named);
  const stem = cutToBytes(
    named.slice(0, named.length - extension.length),
    downloadNameMaxBytes - utf8Length(extension),
  ).replace(/[\s.]+$/u, "");
  return stem.length === 0 ? fallbackDownloadName : `${stem}${extension}`;
};

/**
 * The `n`-th name tried for a download whose `name` is taken: `name` for
 * 0, then "report (1).pdf", "report (2).pdf", as Finder names copies.
 */
export const numberedName = (name: string, n: number) => {
  if (n === 0) {
    return name;
  }
  const extension = extensionOf(name);
  return `${name.slice(0, name.length - extension.length)} (${n})${extension}`;
};

/** How many numbered names a download tries before it fails. */
export const maxNumberedNames = 1000;

/** The bytes a player asked for, from `start` to `end` included. */
export interface MediaSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * The bytes a `<video>` or `<audio>` asks for in its `range` header, of a
 * file of `size` bytes: `whole` for none, a span for one range of bytes
 * (`bytes=N-`, `bytes=N-M`, `bytes=-N`, cut to the file), `unsatisfiable`
 * for one that starts past the file's end (answered 416). Anything else
 * (several ranges, another unit, a malformed one) counts as none, as
 * HTTP lets a server do: the whole file.
 */
export const mediaSpanOf = (
  header: string | null,
  size: number,
): MediaSpan | "whole" | "unsatisfiable" => {
  const match = /^bytes=(?:([0-9]{1,16})-([0-9]{0,16})|-([0-9]{1,16}))$/.exec(header?.trim() ?? "");
  if (match === null || size <= 0) {
    return "whole";
  }
  if (match[3] !== undefined) {
    const suffix = Number(match[3]);
    return suffix === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size) {
    return "unsatisfiable";
  }
  return end < start ? "whole" : { start, end };
};
