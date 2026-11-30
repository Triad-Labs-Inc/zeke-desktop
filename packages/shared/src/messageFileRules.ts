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
 * The largest image file, in bytes, the desktop app reads whole to make
 * its preview, whatever it came from (dropped, pasted or chosen): 32 MiB.
 * A larger one is sent with no preview.
 */
export const previewSourceMaxSize = 32 * 1024 * 1024;

/**
 * The most pixels (width times height, as the image's own header says
 * them) of an image the desktop app decodes to make its preview: 50
 * megapixels, 200 MB once decoded, past any phone's or most cameras'
 * photos. A larger one, or one whose header says no size, is sent with no
 * preview and never decoded: a small file can say a picture whose pixels
 * would take gigabytes.
 */
export const previewDecodeMaxPixels = 50_000_000;

/**
 * Whether an image whose header says `size` (`imageSizeOf`, `null` for
 * none) may be decoded for a preview: a size, each side within
 * {@link maxImageSide}, and no more than {@link previewDecodeMaxPixels}.
 * A photo's orientation turns it, which changes neither.
 */
export const canDecodeForPreview = (
  size: { readonly width: number; readonly height: number } | null,
): boolean =>
  size !== null &&
  size.width <= maxImageSide &&
  size.height <= maxImageSide &&
  size.width * size.height <= previewDecodeMaxPixels;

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
 * How long, in hours, the server keeps an upload never sent: its sweep
 * removes it a day after it started. The server's own constant
 * (`unsentFileLifetimeHours` in `@zeke/db`) is checked against this one.
 */
export const unsentUploadLifetimeHours = 24;

/**
 * How old, in hours, an upload in a draft may grow before the desktop app
 * uploads its file again, removing the old one: an hour short of the
 * server's sweep ({@link unsentUploadLifetimeHours}), so a draft left open
 * past a day still sends its files.
 */
export const uploadRefreshAfterHours = unsentUploadLifetimeHours - 1;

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
 * Characters a file name may not hold: the controls (`Cc`: C0, C1, DEL),
 * the format characters (`Cf`: every text direction control, U+061C,
 * U+200E and U+200F, U+202A to U+202E, U+2066 to U+2069, and the
 * zero-width ones, U+200B to U+200D, U+2060, U+FEFF), and the line and
 * paragraph separators. A direction control can make a name read as
 * another (`photo<RLO>gpj.exe`); a zero-width one makes a name that looks
 * empty or like another's. (A ZWJ emoji sequence loses its joiners in
 * {@link cleanFileName}, and shows as its separate emoji.)
 */
const forbiddenNameCharacter = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const forbiddenNameCharacters = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const formatCharacters = /\p{Cf}/gu;

/**
 * Characters that draw nothing yet are not whitespace to Unicode: the
 * braille blank (U+2800) and the Hangul fillers (U+115F, U+1160, U+3164,
 * U+FFA0). A run of them pushes `.exe` out of sight as spaces do, and a
 * name of only them looks empty, so they count as spaces: cleaned into
 * one, refused as `spacing` (or `empty`, alone).
 */
const blankLookingCharacters = /[\u115f\u1160\u2800\u3164\uffa0]/gu;
const blankLookingCharacter = /[\u115f\u1160\u2800\u3164\uffa0]/u;

/**
 * Invisible marks that are not format characters: the combining grapheme
 * joiner (U+034F), and a variation selector (U+FE00 to U+FE0F, U+E0100 to
 * U+E01EF) anywhere but straight after an emoji, where it only picks the
 * emoji's look. Elsewhere they hide in a name as zero-width characters do.
 */
const invisibleMark = /\u034f|(?<!\p{Extended_Pictographic})[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const invisibleMarks = /\u034f|(?<!\p{Extended_Pictographic})[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const pathSeparator = /[/\\]/;

/** The longest extension {@link cleanFileName} keeps when it cuts a name. */
const keptExtensionMaxLength = 16;

/** Why a file name cannot be used. */
export type FileNameProblem = "empty" | "too-long" | "not-allowed" | "spacing";

/**
 * `name` made into one the server takes, for an app to apply to the name
 * the computer gave before it starts an upload, so an honest app is never
 * refused for a name it could fix:
 *
 * 1. a lone surrogate becomes U+FFFD;
 * 2. only the base name is kept: everything up to the last `/` or `\`
 *    goes (`../../x` is `x`, `C:\a\b.txt` is `b.txt`);
 * 3. format characters (direction controls, zero-width ones) go;
 * 4. every whitespace character (tabs, line breaks, no-break and wide
 *    spaces included), and every blank-looking one (the braille blank, the
 *    Hangul fillers), becomes a space;
 * 5. what controls remain go, and so do the combining grapheme joiner and
 *    any variation selector not straight after an emoji, before spaces are
 *    collapsed, so nothing between two spaces can leave the two side by
 *    side;
 * 6. every run of spaces becomes one, and the ends are trimmed, so no run
 *    of spaces can push `.exe` out of sight;
 * 7. a name longer than {@link fileNameMaxLength} is cut in its stem,
 *    keeping its extension (up to 16 characters), never inside a character.
 *
 * The result can still be refused as `empty` (nothing left, or only
 * dots): the app then names the file itself, say `file`. It does not touch
 * Windows device names (`CON`, `aux.txt`) or leading dots: those are only
 * a problem when a file is saved, so the app's save step handles them.
 * `fileNameProblem(cleanFileName(name))` is `undefined` or `empty`.
 */
export const cleanFileName = (name: string): string => {
  const base = name.toWellFormed().split(/[/\\]/).at(-1) ?? "";
  const cleaned = base
    .replace(formatCharacters, "")
    .replace(/\s/gu, " ")
    .replace(blankLookingCharacters, " ")
    .replace(forbiddenNameCharacters, "")
    .replace(invisibleMarks, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (cleaned.length <= fileNameMaxLength) {
    return cleaned;
  }
  const dot = cleaned.lastIndexOf(".");
  const extension =
    dot > 0 && cleaned.length - dot <= keptExtensionMaxLength ? cleaned.slice(dot) : "";
  const stem = Array.from(extension === "" ? cleaned : cleaned.slice(0, dot));
  let cut = "";
  for (const character of stem) {
    if (cut.length + character.length + extension.length > fileNameMaxLength) {
      break;
    }
    cut += character;
  }
  return `${cut.trimEnd()}${extension}`;
};

/**
 * What is wrong with `name` as a file's name, or `undefined` when it can
 * be used. A name is only ever shown and offered as the download's name,
 * never a path or a key in storage, but it is shown to other people, so
 * the server refuses what could mislead them:
 *
 * - `not-allowed`: not well-formed UTF-16, a character of
 *   {@link forbiddenNameCharacter} (controls, direction and zero-width
 *   characters, line separators), an {@link invisibleMark} (the combining
 *   grapheme joiner, a variation selector not straight after an emoji), or
 *   a path separator (`/`, `\`);
 * - `empty`: nothing but whitespace and blank-looking characters, or only
 *   dots (`.`, `..`);
 * - `too-long`: longer than {@link fileNameMaxLength};
 * - `spacing`: whitespace at either end, a run of two or more, any
 *   whitespace but a plain space, or a blank-looking character
 *   ({@link blankLookingCharacters}).
 *
 * Every one of them but `empty` is what {@link cleanFileName} fixes, so an
 * app that cleans a name first is refused only for an empty one.
 */
export const fileNameProblem = (name: string): FileNameProblem | undefined => {
  if (
    !name.isWellFormed() ||
    forbiddenNameCharacter.test(name) ||
    invisibleMark.test(name) ||
    pathSeparator.test(name)
  ) {
    return "not-allowed";
  }
  const trimmed = name.replace(blankLookingCharacters, " ").trim();
  if (trimmed.length === 0 || /^\.+$/.test(trimmed)) {
    return "empty";
  }
  if (name.length > fileNameMaxLength) {
    return "too-long";
  }
  if (
    trimmed !== name ||
    blankLookingCharacter.test(name) ||
    /\s\s/u.test(name) ||
    /[^\S ]/u.test(name)
  ) {
    return "spacing";
  }
  return undefined;
};
