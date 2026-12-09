/**
 * The rules for files sent with messages, in a file that imports nothing,
 * so the desktop window can check a file as it is attached without
 * bundling Effect. `MessageFiles.ts` builds its Schemas from these, and the
 * server checks every request with them.
 *
 * A file reaches the server in pieces (see `MessageFiles.ts`): every piece
 * but the last is {@link filePieceSize} bytes, the last holds the rest. A
 * file is shown in a message as a picture only when its first bytes say
 * it is one of {@link fileKinds}, and played or read in place only when
 * they say it is one of {@link mediaKinds}; any other file, whatever its
 * name says, is offered as a download.
 */

/**
 * The largest file, in bytes: 1 GiB (1,073,741,824 bytes), which the
 * window words "1 GB" (`maxFileSizeWords` in `fileSizes.ts`). It is sent in
 * 128 pieces of {@link filePieceSize}, far inside R2's 10,000 parts of a
 * multipart upload.
 */
export const maxFileSize = 1024 * 1024 * 1024;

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
 * The largest video, sound or PDF, in bytes, the desktop app reads whole
 * into memory: to draw a video's poster or read a sound's length when it
 * has only the file's path, to draw a PDF's first page at send time, and to
 * open a PDF in its reader: 256 MiB. A larger one is sent with no poster,
 * length or page count, and a saved PDF larger than it is a plain card
 * that downloads. A video and a sound in a message stream, whatever their
 * size, so they play past it.
 */
export const mediaSourceMaxSize = 256 * 1024 * 1024;

/**
 * Whether a message's PDF of `size` bytes opens in the window's reader,
 * which reads it whole into memory: more than nothing and at most
 * {@link mediaSourceMaxSize}. A larger one shows as a plain card, a
 * download, for the desktop app's main process and its window alike.
 */
export const pdfOpensInReader = (size: number) => size > 0 && size <= mediaSourceMaxSize;

/**
 * The largest pasted file with no file behind it (a picture copied from a
 * page, say), in bytes: 100 MiB. Its bytes cross from the window to the
 * main process in one message and are held in memory until sent, so they
 * keep the limit files had before {@link maxFileSize} grew; a larger one is
 * not taken ("Zeke could not read 1 file."). A file with a path is read from the disk a piece at a
 * time, up to {@link maxFileSize}.
 */
export const pastedFileMaxSize = 100 * 1024 * 1024;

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

/**
 * How many first bytes {@link detectFileKind} and {@link detectMediaKind}
 * read: enough for a WebM's DocType and an Ogg stream's first packet.
 */
export const fileKindSniffLength = 64;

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
 * UTF-16 well-formedness helpers, written out instead of ES2024
 * `String.prototype.isWellFormed` / `toWellFormed` so this module runs on Hermes.
 */
const isWellFormedUtf16 = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

const toWellFormedUtf16 = (text: string): string => {
  let result = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      result += `${text.slice(start, index)}\uFFFD`;
      start = index + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += `${text.slice(start, index)}\uFFFD`;
      start = index + 1;
    }
  }
  return start === 0 ? text : result + text.slice(start);
};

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
  const base = toWellFormedUtf16(name).split(/[/\\]/).at(-1) ?? "";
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
    !isWellFormedUtf16(name) ||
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

/**
 * The kinds of file a message plays or reads in place, besides the image
 * kinds: decided from the bytes, never the name, by
 * {@link detectMediaKind}. A file is of at most one of `fileKinds` and
 * `mediaKinds`.
 *
 * They travel apart from an image's `kind` on the wire (`MessageFile.media`
 * in `MessageFiles.ts`), because a desktop app before them (0.1.13 and
 * earlier) reads `kind` as one of the four image kinds and refuses a page
 * that says anything else: for such an app these files stay what they
 * always were, a card that downloads.
 */
export const mediaKinds = [
  "mp4",
  "mov",
  "webm",
  "mp3",
  "m4a",
  "wav",
  "ogg",
  "flac",
  "pdf",
] as const;

export type MediaKind = (typeof mediaKinds)[number];

/** What a media kind is: a video to play, a sound to play, or a PDF to read. */
export type MediaFamily = "video" | "audio" | "pdf";

/** The family of each media kind. */
export const mediaFamilies: Readonly<Record<MediaKind, MediaFamily>> = {
  mp4: "video",
  mov: "video",
  webm: "video",
  mp3: "audio",
  m4a: "audio",
  wav: "audio",
  ogg: "audio",
  flac: "audio",
  pdf: "pdf",
};

/**
 * The `content-type` the server answers for each media kind. A video and
 * a sound are served inline, to be played; a PDF is served as
 * `application/pdf` but always as an attachment, never to be opened as a
 * page: only the desktop app's own renderer reads its bytes.
 */
export const mediaContentTypes: Readonly<Record<MediaKind, string>> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
};

/** Whether `value` names one of {@link mediaKinds}: a loose read, for what an app gets on the wire. */
export const isMediaKind = (value: unknown): value is MediaKind =>
  typeof value === "string" && (mediaKinds as ReadonlyArray<string>).includes(value);

/** The family of `kind`, or `null` for none. */
export const mediaFamilyOf = (kind: MediaKind | null): MediaFamily | null =>
  kind === null ? null : mediaFamilies[kind];

/** The media kinds whose preview the uploader's app may send: a video's poster, a PDF's first page. */
export const mediaKindsWithPreview = mediaKinds.filter(
  (kind) => mediaFamilies[kind] !== "audio",
) as ReadonlyArray<MediaKind>;

/** The media kinds that carry a duration: a video's and a sound's. */
export const mediaKindsWithDuration = mediaKinds.filter(
  (kind) => mediaFamilies[kind] !== "pdf",
) as ReadonlyArray<MediaKind>;

/** The media kinds that carry a width and height (a video's frame): only videos. */
export const mediaKindsWithSize = mediaKinds.filter(
  (kind) => mediaFamilies[kind] === "video",
) as ReadonlyArray<MediaKind>;

/**
 * The longest duration an app may give for a video or a sound, in
 * milliseconds: a week. Only for showing, and only a sanity bound (a
 * 1 GiB sound at the lowest bit rates can last longer: the window then
 * reads its length as none, and sends none).
 */
export const maxMediaDurationMillis = 7 * 24 * 60 * 60 * 1000;

/** The most pages an app may give for a PDF: only for showing, and only a sanity bound. */
export const maxPdfPages = 100_000;

/**
 * The ISO base media file brands (the `ftyp` box's major brand) read as
 * each kind. Others (HEIF and AVIF pictures, 3GPP, CMAF fragments' own
 * brands, Apple's protected `M4P `) are not media kinds: a download.
 */
const isoBrands: ReadonlyArray<readonly [string, MediaKind]> = [
  ["isom", "mp4"],
  ["iso2", "mp4"],
  ["iso4", "mp4"],
  ["iso5", "mp4"],
  ["iso6", "mp4"],
  ["mp41", "mp4"],
  ["mp42", "mp4"],
  ["avc1", "mp4"],
  ["mmp4", "mp4"],
  ["dash", "mp4"],
  ["MSNV", "mp4"],
  ["M4V ", "mp4"],
  ["M4VH", "mp4"],
  ["M4VP", "mp4"],
  ["qt  ", "mov"],
  ["M4A ", "m4a"],
];

const readAscii = (bytes: Uint8Array, at: number, length: number) =>
  bytes.length < at + length
    ? undefined
    : String.fromCharCode(...Array.from(bytes.subarray(at, at + length)));

/** An ISO base media file (MP4, M4V, MOV, M4A): its `ftyp` box first, of a sane size, and a brand we play. */
const isoMediaKind = (bytes: Uint8Array): MediaKind | null => {
  if (readAscii(bytes, 4, 4) !== "ftyp" || bytes.length < 12) {
    return null;
  }
  const boxSize = ((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8);
  const size = boxSize + (bytes[3] ?? 0);
  if (size < 12 || size > 4096) {
    return null;
  }
  const brand = readAscii(bytes, 8, 4);
  return isoBrands.find(([name]) => name === brand)?.[1] ?? null;
};

/**
 * A WebM: an EBML header (`1A 45 DF A3`) whose DocType element (`42 82`,
 * a one-byte size, then the text) says `webm`. Matroska (`matroska`) is
 * not one: Chromium does not promise to play it.
 */
const isWebm = (bytes: Uint8Array): boolean => {
  if (!startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return false;
  }
  for (let at = 4; at + 2 < bytes.length; at += 1) {
    if (bytes[at] === 0x42 && bytes[at + 1] === 0x82) {
      const sizeByte = bytes[at + 2] ?? 0;
      // A one-byte EBML size: its top bit set, the rest the length.
      if ((sizeByte & 0x80) === 0) {
        return false;
      }
      return readAscii(bytes, at + 3, sizeByte & 0x7f) === "webm";
    }
  }
  return false;
};

/**
 * An Ogg stream whose first packet is Opus's (`OpusHead`) or Vorbis's
 * identification header (`01 vorbis`): a sound. Ogg holding anything else
 * (Theora video, FLAC, Speex) is not a media kind.
 */
const isOggAudio = (bytes: Uint8Array): boolean => {
  if (!startsWith(bytes, ascii("OggS")) || bytes.length < 27) {
    return false;
  }
  // The first page's header is 27 bytes and its segment table, whose
  // length is the 27th byte; the first packet starts after them.
  const packet = 27 + (bytes[26] ?? 0);
  return (
    startsWith(bytes, ascii("OpusHead"), packet) || startsWith(bytes, ascii("\x01vorbis"), packet)
  );
};

/**
 * An MP3: an ID3v2 tag (`ID3`, a major version of 2 to 4, a revision that
 * is not `FF`), or an MPEG audio frame of layer III: eleven sync bits, a
 * version that is not the reserved one, a bit rate that is neither free
 * nor the bad one, and a sample rate that is not reserved. (AAC's ADTS
 * frames have the sync bits and layer 0: not one.)
 */
const isMp3 = (bytes: Uint8Array): boolean => {
  if (startsWith(bytes, ascii("ID3")) && bytes.length >= 5) {
    const major = bytes[3] ?? 0;
    return major >= 2 && major <= 4 && bytes[4] !== 0xff;
  }
  if (bytes.length < 3 || bytes[0] !== 0xff) {
    return false;
  }
  const second = bytes[1] ?? 0;
  const third = bytes[2] ?? 0;
  const version = (second >> 3) & 0b11;
  const layer = (second >> 1) & 0b11;
  const bitRate = (third >> 4) & 0b1111;
  const sampleRate = (third >> 2) & 0b11;
  return (
    (second & 0xe0) === 0xe0 &&
    version !== 0b01 &&
    layer === 0b01 &&
    bitRate !== 0 &&
    bitRate !== 0b1111 &&
    sampleRate !== 0b11
  );
};

/**
 * The media kind of a file from its first bytes (up to
 * {@link fileKindSniffLength} of them), or `null` when they are none of
 * {@link mediaKinds}, whatever the file's name says. An image is never one
 * ({@link detectFileKind} comes first):
 *
 * - MP4, M4V, MOV and M4A: an ISO base media `ftyp` box whose major brand
 *   is one of {@link isoBrands};
 * - WebM: an EBML header with the DocType `webm`;
 * - MP3: an ID3v2 tag, or a layer III frame;
 * - WAV: `RIFF`, four bytes of size, `WAVE`;
 * - OGG: an Ogg page carrying Opus or Vorbis;
 * - FLAC: `fLaC`;
 * - PDF: `%PDF-` and a digit.
 */
export const detectMediaKind = (bytes: Uint8Array): MediaKind | null => {
  if (detectFileKind(bytes) !== null) {
    return null;
  }
  const iso = isoMediaKind(bytes);
  if (iso !== null) {
    return iso;
  }
  if (isWebm(bytes)) {
    return "webm";
  }
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WAVE"), 8)) {
    return "wav";
  }
  if (isOggAudio(bytes)) {
    return "ogg";
  }
  if (startsWith(bytes, ascii("fLaC"))) {
    return "flac";
  }
  if (startsWith(bytes, ascii("%PDF-")) && /[0-9]/.test(readAscii(bytes, 5, 1) ?? "")) {
    return "pdf";
  }
  if (isMp3(bytes)) {
    return "mp3";
  }
  return null;
};

/**
 * File name extensions Zeke never takes, read on the last extension of the
 * name, whatever its case: programs, installers, scripts that Windows runs
 * on a double click, shortcuts and settings files that run something.
 * Someone in a workspace may be an outsider, and a file in a message looks
 * as trusted as the person who sent it.
 *
 * - Windows: programs and libraries (`exe`, `com`, `scr`, `pif`, `cpl`,
 *   `dll`, `sys`), installers (`msi`, `msix`, `msixbundle`, `msp`, `appx`,
 *   `appxbundle`, `application`, `appref-ms`), scripts run by a double
 *   click (`bat`, `cmd`, `ps1`, `psm1`, `vbs`, `vbe`, `js`, `jse`, `wsf`,
 *   `wsh`, `wsc`, `hta`: `js` runs under Windows Script Host, not a
 *   browser), and files that run something (`lnk`, `url`, `reg`, `scf`,
 *   `gadget`, `msc`, `chm`, `inf`, `settingcontent-ms`, `library-ms`);
 * - disk images (`iso`, `img`, `vhd`, `vhdx`): Windows mounts them on a
 *   double click, and the files inside lose the downloaded-file mark, so
 *   a program in one opens with no SmartScreen warning;
 * - macOS: apps and installers (`app`, `pkg`, `mpkg`), scripts Terminal
 *   runs on a double click (`command`, `tool`, `terminal`), and Finder's
 *   shortcuts to a file or an address (`fileloc`, `inetloc`, `webloc`);
 * - Linux and macOS: shell scripts (`sh`) and `appimage`.
 *
 * An extension is everything after the name's last dot, so one written
 * with a dash (`settingcontent-ms`) is read whole.
 *
 * Not blocked, on purpose: `py` and `jar` (teams share code, and nothing
 * runs them on a double click from a download: a download carries no
 * execute bit, and Windows runs no Python or Java on its own), `zip` and
 * `dmg` (an archive, and macOS's disk image, which macOS quarantines like
 * every download, so Gatekeeper still checks what is inside). A program
 * inside an archive is not looked for: a zipped program can still be
 * sent.
 */
export const blockedFileExtensions: ReadonlyArray<string> = [
  // Windows: programs and libraries.
  "exe",
  "com",
  "scr",
  "pif",
  "cpl",
  "dll",
  "sys",
  // Windows: installers.
  "msi",
  "msix",
  "msixbundle",
  "msp",
  "appx",
  "appxbundle",
  "application",
  "appref-ms",
  // Windows: scripts run by a double click.
  "bat",
  "cmd",
  "ps1",
  "psm1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "wsh",
  "wsc",
  "hta",
  // Windows: files that run something.
  "lnk",
  "url",
  "reg",
  "scf",
  "gadget",
  "msc",
  "chm",
  "inf",
  "settingcontent-ms",
  "library-ms",
  // Disk images, whose contents skip Windows' downloaded-file warning.
  "iso",
  "img",
  "vhd",
  "vhdx",
  // macOS: apps, installers, Terminal's scripts and Finder's shortcuts.
  "app",
  "pkg",
  "mpkg",
  "command",
  "tool",
  "terminal",
  "fileloc",
  "inetloc",
  "webloc",
  // Linux and macOS.
  "sh",
  "appimage",
];

/**
 * Whether `name` ends in one of {@link blockedFileExtensions}, in any case.
 * Dots and whitespace at the end are passed over first (Windows drops
 * them when it saves a file, so `setup.exe.` and `setup.exe ` are
 * `setup.exe` there), and so are the characters {@link cleanFileName}
 * removes, so a name is judged as it will be shown and saved.
 */
export const isBlockedFileName = (name: string): boolean => {
  const shown = cleanFileName(name).replace(/[.\s]+$/u, "");
  const dot = shown.lastIndexOf(".");
  if (dot < 0) {
    return false;
  }
  const extension = shown.slice(dot + 1).toLowerCase();
  return blockedFileExtensions.includes(extension);
};

/**
 * How many first bytes {@link detectExecutable} needs to judge a file
 * (fewer when the file is shorter): a Windows program's PE header sits
 * where its DOS header points, past `fileKindSniffLength`, and linkers
 * put it within the first few hundred bytes.
 */
export const executableSniffLength = 1024;

/** The 32-bit little-endian number at `offset`, or `null` past the bytes. */
const readUint32LE = (bytes: Uint8Array, offset: number): number | null =>
  offset + 4 > bytes.length
    ? null
    : (bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24)) >>>
      0;

/** Where a DOS header keeps the offset of the PE header (`e_lfanew`). */
const peOffsetField = 0x3c;

/**
 * Whether `bytes` start a Windows program: `MZ`, then the PE signature
 * (`PE\0\0`) at the offset the DOS header names at 0x3C. Text that only
 * starts with "MZ" is no program. A header that points past the bytes
 * given is not refused: callers hand {@link executableSniffLength} bytes,
 * which holds the PE header of every program a linker writes.
 */
const isWindowsProgram = (bytes: Uint8Array): boolean => {
  if (!startsWith(bytes, [0x4d, 0x5a])) {
    return false;
  }
  const offset = readUint32LE(bytes, peOffsetField);
  return offset !== null && startsWith(bytes, [0x50, 0x45, 0x00, 0x00], offset);
};

/**
 * Whether a file's first bytes (up to {@link executableSniffLength}) say
 * it is a program, whatever its name:
 *
 * - Windows: `MZ` and a PE header where it points (`isWindowsProgram`);
 * - Linux and other Unix: ELF (`7F 45 4C 46`);
 * - macOS: Mach-O, 32 and 64 bits in either byte order (`FE ED FA CE`,
 *   `FE ED FA CF`, `CE FA ED FE`, `CF FA ED FE`), and a universal binary
 *   (`CA FE BA BE`, `CA FE BA BF` for its 64-bit form).
 *
 * `CA FE BA BE` also starts a Java class file, which is refused too:
 * accepted, as nobody sends a lone class file to a channel. A DOS program
 * with no PE header is taken: Windows has not run one since its 32-bit
 * versions.
 */
export const detectExecutable = (bytes: Uint8Array): boolean =>
  isWindowsProgram(bytes) ||
  startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46]) ||
  startsWith(bytes, [0xfe, 0xed, 0xfa, 0xce]) ||
  startsWith(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
  startsWith(bytes, [0xce, 0xfa, 0xed, 0xfe]) ||
  startsWith(bytes, [0xcf, 0xfa, 0xed, 0xfe]) ||
  startsWith(bytes, [0xca, 0xfe, 0xba, 0xbe]) ||
  startsWith(bytes, [0xca, 0xfe, 0xba, 0xbf]);
