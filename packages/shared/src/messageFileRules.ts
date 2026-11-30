/**
 * The rules for files sent with messages, in a file that imports nothing,
 * so the desktop window can check a file as it is attached without
 * bundling Effect. `MessageFiles.ts` builds its Schemas from these, and the
 * server checks every request with them.
 *
 * A file reaches the server in pieces (see `MessageFiles.ts`): every piece
 * but the last is {@link filePieceSize} bytes, the last holds the rest. A
 * file is shown in a message only when its first bytes say it is one of
 * {@link fileKinds}; any other file, whatever its name says, is offered as
 * a download.
 */

/** The largest file, in bytes: 100 MiB. */
export const maxFileSize = 100 * 1024 * 1024;

/**
 * The smallest size R2 takes for every part of a multipart upload but the
 * last, which must all have one size: 5 MiB. {@link filePieceSize} keeps
 * above it; the tests' in-memory store holds every upload to it.
 */
export const storeMinPieceSize = 5 * 1024 * 1024;

/**
 * The size of every piece of a file but the last, in bytes: 8 MiB. R2
 * wants every part but the last at least {@link storeMinPieceSize}, all of
 * one size, and a Worker's request body is limited (100 MB on the smaller
 * plans): 8 MiB keeps well inside both. The server answers it at the start
 * of each upload (`FileUploadStarted.pieceSize`), so an app reads it from
 * there rather than from here, and passes it to {@link piecesOf} and
 * {@link pieceLengthOf}.
 */
export const filePieceSize = 8 * 1024 * 1024;

/** The most files one message may carry. */
export const maxFilesPerMessage = 10;

/** The largest preview of an image, in bytes. */
export const filePreviewMaxSize = 256 * 1024;

/** The longest file name, as JavaScript string length (UTF-16 code units). */
export const fileNameMaxLength = 255;

/**
 * The largest width or height an app may give for an image. Only for
 * layout, and only a sanity bound: JPEG and WebP cannot be larger.
 */
export const maxImageSide = 65_535;

/**
 * How many uploads one person may start in a minute, across every
 * workspace and channel: past it the start is refused with
 * `TooManyUploads` (429), and the app waits a little.
 */
export const fileUploadsPerMinute = 30;

/**
 * How many uploads one person may have open at once: started and not yet
 * sent or removed, complete ones waiting to be sent included, so it also
 * bounds the bytes one person can park unseen (with {@link maxFileSize}).
 * Past it a start is refused with `TooManyOpenUploads` (409). An upload
 * left open is swept a day after it started.
 */
export const maxOpenUploads = 20;

/**
 * How many times, on average, each piece of an upload may be stored: a
 * file of `n` pieces takes at most `n` times this many piece writes, a
 * piece sent again and one the store failed included. It bounds the bytes
 * one upload can make the server write to a few times its size. Past it a
 * piece is refused with `TooManyFileWrites` (409): the app removes the
 * upload and starts it again.
 */
export const fileWritesPerPiece = 5;

/**
 * How many times one upload's preview may be stored, failed writes
 * included. Past it a preview is refused with `TooManyFileWrites` (409);
 * the file still completes and sends, without a new preview.
 */
export const maxPreviewWrites = 5;

/** The kinds of file a message shows inline: decided from the bytes, never the name. */
export const fileKinds = ["png", "jpeg", "gif", "webp"] as const;

export type FileKind = (typeof fileKinds)[number];

/** The kinds a preview may be: an image kind with no animation to cut. */
export const previewKinds = ["png", "jpeg", "webp"] as const satisfies ReadonlyArray<FileKind>;

export type PreviewKind = (typeof previewKinds)[number];

/** The `content-type` the server answers for each kind, and only for those. */
export const fileContentTypes: Readonly<Record<FileKind, string>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** How many first bytes {@link detectFileKind} needs. */
export const fileKindSniffLength = 12;

const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>, at = 0) =>
  bytes.length >= at + signature.length &&
  signature.every((byte, index) => bytes[at + index] === byte);

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));

/**
 * The kind of a file from its first bytes (at least
 * {@link fileKindSniffLength} of them), or `null` when they are none of
 * {@link fileKinds}: SVG, HTML and every other file are `null`, whatever
 * their name.
 *
 * - PNG: `89 50 4E 47 0D 0A 1A 0A`
 * - JPEG: `FF D8 FF`
 * - GIF: `GIF87a` or `GIF89a`
 * - WebP: `RIFF`, four bytes of size, `WEBP`
 */
export const detectFileKind = (bytes: Uint8Array): FileKind | null => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "png";
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return "jpeg";
  }
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) {
    return "gif";
  }
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) {
    return "webp";
  }
  return null;
};

/** Whether a kind may be a preview's: see {@link previewKinds}. */
export const isPreviewKind = (kind: FileKind | null): kind is PreviewKind =>
  kind !== null && (previewKinds as ReadonlyArray<FileKind>).includes(kind);

/**
 * How many pieces a file of `size` bytes is sent in, in pieces of
 * `pieceSize` bytes: the app passes the `pieceSize` the server answered at
 * the start (`FileUploadStarted`), the server its own {@link filePieceSize}.
 */
export const piecesOf = (size: number, pieceSize: number) => Math.ceil(size / pieceSize);

/**
 * The length of piece `piece` (1 to {@link piecesOf}) of a file of `size`
 * bytes sent in pieces of `pieceSize` bytes: `pieceSize`, except the last,
 * which holds the rest.
 */
export const pieceLengthOf = (size: number, piece: number, pieceSize: number) => {
  const pieces = piecesOf(size, pieceSize);
  return piece < pieces ? pieceSize : size - pieceSize * (pieces - 1);
};

/**
 * Characters a file name may not hold: the C0 and C1 controls and DEL,
 * the line and paragraph separators, and the text direction controls,
 * which could make a name read as another (`photo<RLO>gpj.exe`).
 */
const forbiddenNameCharacters =
  // oxlint-disable-next-line no-control-regex -- matching controls is the point
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** Why a file name cannot be used. */
export type FileNameProblem = "empty" | "too-long" | "not-allowed";

/**
 * What is wrong with `name` as a file's name, or `undefined` when it can
 * be used. A name is only ever shown and offered as the download's name:
 * it never names a path or a key in storage, so slashes and dots are
 * fine. It is refused when it is empty or only whitespace, longer than
 * {@link fileNameMaxLength}, not well-formed UTF-16, or holds a character
 * of {@link forbiddenNameCharacters}.
 */
export const fileNameProblem = (name: string): FileNameProblem | undefined => {
  if (!name.isWellFormed() || forbiddenNameCharacters.test(name)) {
    return "not-allowed";
  }
  if (name.trim().length === 0) {
    return "empty";
  }
  if (name.length > fileNameMaxLength) {
    return "too-long";
  }
  return undefined;
};
