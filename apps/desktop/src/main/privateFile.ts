import { randomUUID } from "node:crypto";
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
 */
export const writePrivateFile = async (filePath: string, contents: string) => {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  // Only a file this call created is ever removed on failure.
  let created = false;
  try {
    const file = await open(temporaryPath, "wx", 0o600);
    created = true;
    try {
      await file.writeFile(contents, "utf8");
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
};
