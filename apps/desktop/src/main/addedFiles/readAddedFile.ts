import { lstat } from "node:fs/promises";
import path from "node:path";
import { openFileNoFollowAsync } from "../../studio/fsHelpers.ts";
import { docxMaxBytes } from "../docFiles/readDocx.ts";
import { type FileRefusal, fileRefusals } from "./addedFileWords.ts";

/**
 * A file the person dropped or chose, read once and never written: what
 * kind it is by its name, then its bytes, under a limit and only from the
 * file itself, never through an alias.
 */

/** How a file is read, by its ending. */
export type AddedFileFormat = "word" | "markdown" | "text" | "csv" | "excel";

const formats: Readonly<Record<string, AddedFileFormat>> = {
  docx: "word",
  docm: "word",
  md: "markdown",
  markdown: "markdown",
  txt: "text",
  text: "text",
  csv: "csv",
  xlsx: "excel",
  xlsm: "excel",
};

/** The endings the file chooser offers. */
export const addedFileEndings = Object.keys(formats);

const oldOffice: Readonly<Record<string, string>> = { doc: ".docx", xls: ".xlsx" };

/** The most megabytes read of each: past them, no file of its kind fits one document. */
const maxMegabytes: Readonly<Record<AddedFileFormat, number>> = {
  word: docxMaxBytes / (1024 * 1024),
  markdown: 5,
  text: 5,
  csv: 10,
  excel: 32,
};

const endingOf = (name: string) => path.extname(name).slice(1).toLowerCase();

export const addedFileFormatOf = (name: string): AddedFileFormat | undefined => {
  const ending = endingOf(name);
  return Object.hasOwn(formats, ending) ? formats[ending] : undefined;
};

/** A name safe to show in a sentence: no control or direction marks, and not endless. */
export const shownFileName = (name: string): string => {
  const plain = name
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .toWellFormed()
    .trim();
  const characters = Array.from(plain);
  if (characters.length === 0) return "This file";
  return characters.length <= 80
    ? plain
    : `${characters.slice(0, 60).join("")}…${characters.slice(-15).join("")}`;
};

/** The title a document gets from its file's name. */
export const titleOfFileName = (name: string): string => {
  const plain = name
    .slice(0, name.length - path.extname(name).length)
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "")
    .toWellFormed()
    .trim();
  return Array.from(plain).slice(0, 200).join("").trim();
};

const codeOf = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

const refusalOfError = (error: unknown, name: string): FileRefusal => {
  switch (codeOf(error)) {
    case "ENOENT":
    case "ENOTDIR":
      return fileRefusals.gone(name);
    case "EACCES":
    case "EPERM":
      return fileRefusals.notAllowed(name);
    default:
      return fileRefusals.notRead(name);
  }
};

/** Why the file at `filePath` can't be added, as far as its name and place tell; `null` for one to read. */
export const refusalBeforeReading = async (filePath: string): Promise<FileRefusal | null> => {
  const name = shownFileName(path.basename(filePath));
  let found;
  try {
    found = await lstat(filePath);
  } catch (error) {
    return refusalOfError(error, name);
  }
  if (found.isSymbolicLink()) return fileRefusals.alias(name);
  const ending = endingOf(filePath);
  // Some documents are folders to the system (`.pages`): their ending says so.
  if (found.isDirectory()) {
    return ["pages", "numbers", "key", "rtfd"].includes(ending)
      ? fileRefusals.unsupported(name)
      : fileRefusals.folder(name);
  }
  if (Object.hasOwn(oldOffice, ending)) return fileRefusals.oldOffice(name, oldOffice[ending]!);
  return addedFileFormatOf(filePath) === undefined || !found.isFile()
    ? fileRefusals.unsupported(name)
    : null;
};

/** What a Finder alias starts with: it is a file of its own, whatever its name says. */
const finderAlias = Buffer.from("book\0\0\0\0mark\0\0\0\0", "latin1");

const refused = (refusal: FileRefusal) => ({ refusal });

/** The bytes of the file, or why it can't be added. */
export const readAddedFile = async (
  filePath: string,
  format: AddedFileFormat,
): Promise<{ readonly bytes: Uint8Array } | { readonly refusal: FileRefusal }> => {
  const name = shownFileName(path.basename(filePath));
  const before = await refusalBeforeReading(filePath);
  if (before !== null) return refused(before);
  const most = maxMegabytes[format] * 1024 * 1024;
  let opened;
  try {
    opened = await openFileNoFollowAsync(filePath);
  } catch (error) {
    return refused(refusalOfError(error, name));
  }
  const { handle, stat } = opened;
  try {
    if (stat.size > most) return refused(fileRefusals.overSize(name, maxMegabytes[format]));
    // One byte more than it says it has, to notice one that grows.
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      return refused(fileRefusals.changed(name));
    }
    if (length === 0) return refused(fileRefusals.empty(name));
    if (bytes.subarray(0, finderAlias.length).equals(finderAlias)) {
      return refused(fileRefusals.alias(name));
    }
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, length) };
  } catch (error) {
    return refused(refusalOfError(error, name));
  } finally {
    await handle.close().catch(() => undefined);
  }
};
