import { customEmojiMaxBytes } from "@zeke/shared/customEmojiNames";
import { Effect } from "effect";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Reading the image of a custom emoji the window hands over, without
 * Electron: the path of a file chosen or dropped (which the preload read
 * from the `File` itself, never a path the page wrote), or the bytes of a
 * pasted image. Each path is untrusted all the same: an absolute path to
 * a regular file this user can read, links followed, opened only to read,
 * without blocking (a FIFO in its place would make a plain `open` wait),
 * and never more than `customEmojiMaxBytes` read. What the bytes are is
 * `customEmojiImageOf`'s to say, after this.
 *
 * Nothing here logs: a path and the bytes are the person's.
 */

/** The image as the preload hands it (`handedEmojiImageOf`). */
export type HandedEmojiImage =
  { readonly path: string } | { readonly size: number; readonly bytes: Uint8Array | null };

/** What reading the image found: its bytes, or why there are none to send. */
export type ReadEmojiImage = Uint8Array | "too-large" | "unreadable";

const readPath = async (rawPath: string): Promise<ReadEmojiImage> => {
  if (rawPath.length === 0 || rawPath.includes("\0") || !path.isAbsolute(rawPath)) {
    return "unreadable";
  }
  const handle = await open(await realpath(rawPath), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const found = await handle.stat();
    if (!found.isFile() || found.size === 0) {
      return "unreadable";
    }
    if (found.size > customEmojiMaxBytes) {
      return "too-large";
    }
    // One byte more than the most, to see a file that grew since.
    const buffer = new Uint8Array(customEmojiMaxBytes + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) {
        break;
      }
      read += bytesRead;
    }
    if (read > customEmojiMaxBytes) {
      return "too-large";
    }
    return read === 0 ? "unreadable" : buffer.slice(0, read);
  } finally {
    await handle.close();
  }
};

/** Reads `image` (see the top of this file). Never fails: what it cannot use it says. */
export const readHandedEmojiImage = (image: HandedEmojiImage): Effect.Effect<ReadEmojiImage> => {
  if ("path" in image) {
    return Effect.promise(() => readPath(image.path).catch((): ReadEmojiImage => "unreadable"));
  }
  if (image.size > customEmojiMaxBytes) {
    return Effect.succeed("too-large");
  }
  return Effect.succeed(
    image.bytes === null || image.bytes.length === 0 || image.bytes.length !== image.size
      ? "unreadable"
      : image.bytes,
  );
};
