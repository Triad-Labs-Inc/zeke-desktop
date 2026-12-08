import type { AttachmentStatus } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";

/**
 * How a file reads in the window, as pure functions: its type word, its
 * line under the name ("PDF · 2.4 MB"), and a long name cut in the middle
 * so its ending stays. The message box's tray uses them, and so does every
 * other place that names a file (an unsent message's files, a saved
 * message's file cards).
 */

/** The longest extension read as a type word; a longer "extension" is part of the name. */
const maxTypeWordLength = 5;

/**
 * The file's type in capitals from its name's extension ("report.pdf":
 * "PDF"), else "File": a name with no dot, one that only starts with one
 * (".env"), or an ending that is not letters and digits or is long.
 */
export function fileTypeWord(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return "File";
  }
  const extension = name.slice(dot + 1);
  return extension.length > 0 &&
    extension.length <= maxTypeWordLength &&
    /^[a-z0-9]+$/i.test(extension)
    ? extension.toUpperCase()
    : "File";
}

/** The line under a file's name: "PDF · 2.4 MB". */
export function fileDetail(name: string, size: number): string {
  return `${fileTypeWord(name)} · ${formatFileSize(size)}`;
}

/** Type words of files a browser would run or draw as a page: never shown inline. */
const downloadOnlyTypes: ReadonlySet<string> = new Set(["SVG", "HTML", "HTM", "XHTML"]);

/**
 * Whether a file's name says it is an SVG or an HTML page ("logo.SVG",
 * "index.htm"), which the window never draws inline, only downloads. Only
 * the words of its card follow this: whether a file shows as a picture is
 * the server's reading of its bytes (`isShownAsImage`), never its name.
 */
export function isDownloadOnlyName(name: string): boolean {
  return downloadOnlyTypes.has(fileTypeWord(name));
}

/** What a saved message's file card says of a download-only file, after its type and size. */
export const downloadOnlyWords = "Download only";

/**
 * The line under a saved message's file card: {@link fileDetail}, and for
 * an SVG or an HTML page, that it only downloads ("SVG · 18 KB · Download
 * only").
 */
export function fileCardDetail(name: string, size: number): string {
  const detail = fileDetail(name, size);
  return isDownloadOnlyName(name) ? `${detail} · ${downloadOnlyWords}` : detail;
}

/**
 * How many characters of a name fit on a file tile's line (228 wide, the
 * name in 13px medium beside its 36px icon) before it is cut.
 */
export const tileNameLength = 22;

/**
 * How many characters of a name fit on a saved message's file card (340
 * wide, the same face, a 28-pixel icon at its right) before it is cut.
 */
export const cardNameLength = 32;

/**
 * `name` cut in the middle with "…" to at most `max` characters, so its
 * ending, with the extension, stays: "Northwind renewal final v3.pdf"
 * reads "Northwind ren…l v3.pdf". Counts characters as people see them
 * (code points), so a cut never splits an emoji's two halves.
 */
export function middleCut(name: string, max = tileNameLength): string {
  const characters = Array.from(name);
  if (characters.length <= max) {
    return name;
  }
  const dot = name.lastIndexOf(".");
  const extensionLength = dot > 0 ? Array.from(name.slice(dot)).length : 0;
  // The ending keeps the extension and a few characters before it, but
  // never more than half of what fits.
  const tail = Math.min(
    Math.max(extensionLength + 4, Math.floor((max - 1) / 3)),
    Math.floor((max - 1) / 2),
  );
  const head = max - 1 - tail;
  return `${characters.slice(0, head).join("")}…${characters.slice(characters.length - tail).join("")}`;
}

/** How far an upload or a download is, in whole percent, 0 to 100 (an empty file is done). */
export function percentOf(doneBytes: number, size: number): number {
  if (size <= 0) {
    return 100;
  }
  return Math.min(100, Math.max(0, Math.floor((doneBytes / size) * 100)));
}

/**
 * Where an attachment in the tray stands, in words for a screen reader:
 * "uploading 40%", "waiting", "upload failed", "too large", "blocked" or
 * "ready".
 */
export function attachmentStateWords(
  status: AttachmentStatus,
  uploadedBytes: number,
  size: number,
): string {
  if (status === "uploading") {
    return `uploading ${percentOf(uploadedBytes, size)}%`;
  }
  if (status === "failed") {
    return "upload failed";
  }
  return status === "too-large" ? "too large" : status;
}

/** A tray item's name for a screen reader: its file's name and where it stands ("report.pdf, uploading 40%"). */
export function attachmentLabel(attachment: {
  readonly name: string;
  readonly status: AttachmentStatus;
  readonly uploadedBytes: number;
  readonly size: number;
}): string {
  return `${attachment.name}, ${attachmentStateWords(attachment.status, attachment.uploadedBytes, attachment.size)}`;
}

/**
 * The line under a tray file's name for where it stands, before any
 * problem: "Ready · 2.4 MB", "Uploading · 64%", "Waiting · 2.4 MB" (the
 * tray draws a clock before it).
 */
export function trayFileDetail(attachment: {
  readonly status: AttachmentStatus;
  readonly uploadedBytes: number;
  readonly size: number;
}): string {
  if (attachment.status === "uploading") {
    return `Uploading · ${percentOf(attachment.uploadedBytes, attachment.size)}%`;
  }
  const size = formatFileSize(attachment.size);
  return attachment.status === "waiting" ? `Waiting · ${size}` : `Ready · ${size}`;
}

/**
 * Over the tray: how many of a message's files the box holds, every one
 * that counts toward `maxFilesPerMessage`, and how many uploads a send
 * would wait for: "3 / 10 files · Waiting for 1 upload…".
 */
export function attachmentCountLine(count: number, unfinished: number): string {
  const held = `${count} / ${maxFilesPerMessage} files`;
  return unfinished === 0
    ? held
    : `${held} · Waiting for ${unfinished} ${unfinished === 1 ? "upload" : "uploads"}…`;
}

/** Why a file a box refused as a program or a disk image (`blocked`) is not attached. */
export const blockedFilesReason =
  "Executable files and disk images are blocked for workspace safety";

/**
 * The start of the notice for a box's blocked files: "setup.exe couldn't
 * be attached" for one, "2 files couldn't be attached" for more.
 */
export function blockedFilesLine(names: ReadonlyArray<string>): string {
  return `${names.length === 1 ? names[0] : `${names.length} files`} couldn't be attached`;
}

/** The extension a pasted image gets from its type. */
const pastedExtensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** A number of a date or time in two digits: "05". */
const twoDigits = (value: number) => String(value).padStart(2, "0");

/**
 * The name a pasted file goes by. A picture copied from a page or a
 * screenshot arrives as "image.png" (or with no name): it gets "Pasted
 * image 2026-11-30 at 14.05.png", in the computer's time. Any other name
 * (a file copied in the Finder) is kept.
 */
export function pastedFileName(name: string, type: string, now: Date): string {
  if (name !== "" && !/^image\.(png|jpe?g|gif|webp)$/i.test(name)) {
    return name;
  }
  const extension = pastedExtensions[type] ?? (name.split(".").pop() || "png");
  const day = `${now.getFullYear()}-${twoDigits(now.getMonth() + 1)}-${twoDigits(now.getDate())}`;
  return `Pasted image ${day} at ${twoDigits(now.getHours())}.${twoDigits(now.getMinutes())}.${extension.toLowerCase()}`;
}

/**
 * Whether a drag carries files from outside (the Finder, the desktop):
 * its `dataTransfer.types` has "Files". A drag of selected text or a link
 * does not, and is left to the page.
 */
export function isFileDrag(types: ReadonlyArray<string> | undefined | null): boolean {
  return types !== undefined && types !== null && Array.from(types).includes("Files");
}
