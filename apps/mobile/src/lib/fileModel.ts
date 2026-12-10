import { formatFileSize, maxFileSizeWords } from "@zeke/shared/fileSizes";
import type { ImageSize } from "@zeke/shared/imageSizes";
import {
  canDecodeForPreview,
  cleanFileName,
  detectExecutable,
  fileNameProblem,
  isBlockedFileName,
  maxFileSize,
  maxFilesPerMessage,
  maxImageSide,
} from "@zeke/shared/messageFileRules";
import {
  type FileRendition,
  previewSourceOf,
  wholeImageMaxPixels,
} from "@zeke/shared/messageFileUrls";
import { uuidPattern } from "@zeke/shared/uuids";
import { fileTypeBlockedSentence } from "./failureCopy.ts";
import type { MessageFile } from "./wire.ts";
import { accountIdPattern } from "./wire.ts";

/**
 * The plain rules of the phone's files: which picked files may be
 * attached, how a message's file is laid out and drawn, and where a
 * download is kept. No React Native here, so the tests run them on Node.
 */

/**
 * The longest side, in pixels, of the preview the phone makes of an image
 * it uploads: the desktop app's (`previewLongestSide` in its
 * `imagePreviews.ts`), enough for a tile on a 2x or 3x screen.
 */
export const previewLongestSide = 720;

/** A file picked on the phone, before it is checked or uploaded. */
export interface PickedFile {
  /** A local `file://` address the platform can read. */
  readonly uri: string;
  /** The name the picker gave, before `cleanFileName`. */
  readonly name: string;
  /** Its size in bytes, as the picker or the file system says. */
  readonly size: number;
  readonly mimeType: string | null;
  /** An image's size, as the picker read it: sent for layout only. */
  readonly width: number | null;
  readonly height: number | null;
  /** Whether it is a picture the chip may show as a thumbnail. */
  readonly isImage: boolean;
}

/** A picked file that may be uploaded: its name as the server takes it. */
export interface CheckedFile extends PickedFile {
  readonly cleanName: string;
}

export interface CandidateCheck {
  readonly accepted: ReadonlyArray<CheckedFile>;
  /** One calm sentence per refused file, or for the files past the limit. */
  readonly problems: ReadonlyArray<string>;
}

/** Why one picked file may not be attached, or `undefined` when it may. */
export const pickedFileProblem = (file: PickedFile): string | undefined => {
  const cleanName = cleanFileName(file.name);
  const shown = cleanName === "" ? "This file" : cleanName;
  if (!Number.isInteger(file.size) || file.size <= 0) {
    return `${shown} is empty.`;
  }
  if (file.size > maxFileSize) {
    return `${shown} is ${formatFileSize(file.size)}. The most is ${maxFileSizeWords}.`;
  }
  if (isBlockedFileName(file.name)) {
    return `${shown}: ${fileTypeBlockedSentence}`;
  }
  if (fileNameProblem(cleanName) !== undefined) {
    return "A file's name can't be used. Rename it and try again.";
  }
  return undefined;
};

/**
 * The picked files that may join a draft already holding `staged` files:
 * each checked by {@link pickedFileProblem} before any upload starts, and
 * no more than `maxFilesPerMessage` in all.
 */
export const checkPickedFiles = (
  picked: ReadonlyArray<PickedFile>,
  staged: number,
): CandidateCheck => {
  const accepted: Array<CheckedFile> = [];
  const problems: Array<string> = [];
  let overLimit = 0;
  for (const file of picked) {
    const problem = pickedFileProblem(file);
    if (problem !== undefined) {
      problems.push(problem);
      continue;
    }
    if (staged + accepted.length >= maxFilesPerMessage) {
      overLimit += 1;
      continue;
    }
    accepted.push({ ...file, cleanName: cleanFileName(file.name) });
  }
  if (overLimit > 0) {
    problems.push(
      `A message holds at most ${String(maxFilesPerMessage)} files, so ${overLimit === 1 ? "1 file wasn't" : `${String(overLimit)} files weren't`} added.`,
    );
  }
  return { accepted, problems };
};

/**
 * Whether a file's first bytes say it is a program (`detectExecutable`):
 * refused before its upload starts, as the server would refuse its first
 * piece.
 */
export const headIsProgram = (head: Uint8Array) => detectExecutable(head);

/** The short badge of a file card: its extension in capitals, or `FILE`. */
export const extensionBadge = (name: string): string => {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return /^[A-Za-z0-9]{1,5}$/.test(extension) ? extension.toUpperCase() : "FILE";
};

/** A file card's second line: its size, as Finder writes it. */
export const fileSizeLabel = (size: number) => formatFileSize(size);

/** The largest side a message tile is laid out with, in points. */
export const tileMaxSide = 240;

/** The flattest or tallest a tile is drawn: past it the picture is cropped to fit. */
const maxAspect = 3;

/** A claimed side the layout may use: a whole number from 1 to `maxImageSide`. */
const sane = (side: number | null): side is number =>
  side !== null && Number.isInteger(side) && side >= 1 && side <= maxImageSide;

/**
 * The size a picture's tile takes, within `maxSide` either way, from the
 * width and height the uploader claimed: a claim missing, or past
 * `maxImageSide`, lays out a square, and an extreme ratio is clamped to
 * {@link maxAspect}.
 */
export const tileSizeOf = (
  file: Pick<MessageFile, "width" | "height">,
  maxSide = tileMaxSide,
): { readonly width: number; readonly height: number } => {
  const { width, height } = file;
  if (!sane(width) || !sane(height)) {
    return { width: maxSide, height: maxSide };
  }
  const ratio = Math.min(maxAspect, Math.max(1 / maxAspect, width / height));
  const shown =
    ratio >= 1
      ? { width: maxSide, height: maxSide / ratio }
      : { width: maxSide * ratio, height: maxSide };
  return { width: Math.round(shown.width), height: Math.round(shown.height) };
};

/** How a message shows one file: a picture tile (from its preview or itself), a picture to open, or a card. */
export type FileView =
  | { readonly kind: "tile"; readonly source: "preview" | "image" }
  /** A picture with no small picture to draw: a quiet tile that opens the large view. */
  | { readonly kind: "picture" }
  | { readonly kind: "card"; readonly source: "preview" | null };

/**
 * The view of a file (`previewSourceOf` decides the tile's bytes, as on
 * the desktop app): only the four image kinds the server read from the
 * bytes are ever drawn; SVG, HTML and every other file is a card that
 * downloads, whatever its name. A video's poster or a PDF's first page
 * shows on its card.
 */
export const fileViewOf = (file: MessageFile): FileView => {
  const source = previewSourceOf(file);
  if (file.kind === null) {
    return { kind: "card", source: source === "preview" ? "preview" : null };
  }
  return source === "none" ? { kind: "picture" } : { kind: "tile", source };
};

/**
 * Whether a picture whose own header says `size` may be decoded for
 * `rendition`: a size, each side within `maxImageSide`, and at most
 * `wholeImageMaxPixels(rendition)` pixels. A preview is held to the
 * decode bound of the desktop app's preview maker too. The uploader's
 * width and height never count here: only the bytes' own header.
 */
export const mayDecode = (size: ImageSize | null, rendition: FileRendition): boolean =>
  size !== null &&
  canDecodeForPreview(size) &&
  size.width * size.height <= wholeImageMaxPixels(rendition);

/** The most bytes of a picture the large view downloads by itself; a larger one opens only when asked. */
export const largeViewMaxSize = 100 * 1024 * 1024;

/**
 * Whether the uploader's claims already put a picture past what
 * `rendition` may draw: its width times height, and for the large view
 * its size in bytes. Checked before any download, so no data is spent on
 * a picture that would be refused; a size not claimed says nothing here,
 * and the picture's own header still decides ({@link mayDecode}).
 */
export const claimedTooLarge = (
  file: Pick<MessageFile, "width" | "height" | "size">,
  rendition: FileRendition,
): boolean => {
  if (rendition === "image" && file.size > largeViewMaxSize) {
    return true;
  }
  const { width, height } = file;
  return width !== null && height !== null && width * height > wholeImageMaxPixels(rendition);
};

/** Extensions Quick Look would show in WebKit, scripts and all: these open in the share sheet. */
const webKitExtensions: ReadonlyArray<string> = ["html", "htm", "xhtml", "svg", "svgz"];

/** Whether a downloaded file opens in the share sheet rather than Quick Look, by its kept name. */
export const opensInShareSheet = (nameOrUri: string): boolean => {
  const last = nameOrUri.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot >= 0 && webKitExtensions.includes(last.slice(dot + 1).toLowerCase());
};

/** The folder under the phone's cache that holds every download. */
export const downloadsFolder = "zeke-files";

/** The longest name a download keeps, extension included. */
const keptNameMaxLength = 120;

/**
 * A file's name made safe to keep on the phone: `cleanFileName` first
 * (no slash, backslash, control or direction character), then no colon,
 * no leading dot and nothing but `.` or `..`, and at most
 * {@link keptNameMaxLength} characters, its extension kept. A name with
 * nothing left is `file`.
 */
export const safeFileName = (name: string): string => {
  const cleaned = cleanFileName(name)
    .replace(/[:/\\]/g, "_")
    .replace(/^[.\s]+/, "")
    .trim();
  const base = cleaned === "" || /^\.+$/.test(cleaned) ? "file" : cleaned;
  if (base.length <= keptNameMaxLength) {
    return base;
  }
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : "";
  const stem = Array.from(extension === "" ? base : base.slice(0, dot));
  let cut = "";
  for (const character of stem) {
    if (cut.length + character.length + extension.length > keptNameMaxLength) {
      break;
    }
    cut += character;
  }
  return `${cut}${extension}`;
};

/** The name a file's preview is kept under, beside its bytes. */
export const previewFileName = ".preview";

/** Where one download is kept, under {@link downloadsFolder}: each part checked to be one plain segment. */
export interface DownloadPlace {
  /** The folders under the downloads folder: the account, the workspace and the file. */
  readonly folders: readonly [string, string, string];
  readonly fileName: string;
}

/**
 * Where a file of `workspaceId` is kept for `accountId`: its preview as
 * `.preview`, which no safe name can be (`safeFileName` drops a leading
 * dot), its bytes under its safe name. Every id is checked first
 * (the account's as `accountIdPattern`, the others as UUIDs), so no part
 * can climb out of the downloads folder; a bad id is `undefined`.
 */
export const downloadPlaceOf = (
  place: { readonly accountId: string; readonly workspaceId: string },
  file: Pick<MessageFile, "id" | "name">,
  part: "file" | "preview",
): DownloadPlace | undefined => {
  if (
    !accountIdPattern.test(place.accountId) ||
    !uuidPattern.test(place.workspaceId) ||
    !uuidPattern.test(file.id)
  ) {
    return undefined;
  }
  return {
    folders: [place.accountId, place.workspaceId.toLowerCase(), file.id.toLowerCase()],
    fileName: part === "preview" ? previewFileName : safeFileName(file.name),
  };
};

/** A picked file's display line on its chip: "Uploading 40%", "Ready", or its problem. */
export const uploadProgressLabel = (stored: number, size: number) =>
  `Uploading ${String(size <= 0 ? 0 : Math.min(100, Math.floor((stored / size) * 100)))}%`;
