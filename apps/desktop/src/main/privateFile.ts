import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Replaces `filePath` with `contents` in one step, readable by this user
 * only. It writes a temporary file beside the target and renames it over
 * the target, so a crash mid-write never leaves half a file.
 *
 * The temporary file has a new random name and is created exclusively
 * (`wx`): a file or symbolic link already at that path makes the write
 * fail, so the file can neither inherit an older file's looser mode
 * nor be written through a link to somewhere else. Mode 0600 applies
 * because the file is new.
 *
 * A missing folder is created first, readable by this user only: a run
 * against another server keeps its files in a folder of its own
 * (`serverAddress.ts`).
 *
 * With `isDurable` the contents have reached the disk itself before it returns, so
 * a power cut right after leaves neither an empty file nor, where the system lets
 * a folder be flushed, the old one.
 */
export const writePrivateFile = async (
  filePath: string,
  contents: string,
  { isDurable = false }: { readonly isDurable?: boolean } = {},
) => {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  // Only a file this call created is ever removed on failure.
  let created = false;
  try {
    const file = await open(temporaryPath, "wx", 0o600);
    created = true;
    try {
      await file.writeFile(contents, "utf8");
      if (isDurable) {
        await file.sync();
      }
    } finally {
      await file.close();
    }
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (created) {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
    throw error;
  }
  if (isDurable) {
    // The new file is in place already, so not being able to flush its folder (Windows) is no failure.
    await syncFolder(path.dirname(filePath)).catch(() => {});
  }
};

const syncFolder = async (folderPath: string) => {
  const folder = await open(folderPath, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
};

/**
 * {@link writePrivateFile}, done before it returns: for what must be on the
 * disk by then, such as words typed just before the app quits. Only for
 * small files.
 */
export const writePrivateFileSync = (filePath: string, contents: string) => {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const file = openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      writeFileSync(file, contents, "utf8");
      // Before the rename, or a power cut could leave an empty file in place of the old one.
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporaryPath, filePath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
};
