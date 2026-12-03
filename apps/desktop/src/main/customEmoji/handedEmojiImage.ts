import { customEmojiMaxBytes } from "@zeke/shared/customEmojiNames";
import { Effect } from "effect";
import { checkPasted, checkPath, readWhole } from "../attachments/attachmentSources.ts";

/**
 * The image to add as the preload hands it (`handedFilesOf`, the same as
 * an attachment's): the path of the `File` chosen or dropped, or a pasted
 * image's bytes (`null` past what the preload reads).
 */
export type HandedEmojiImage =
  | { readonly path: string }
  | { readonly name: string; readonly size: number; readonly bytes: Uint8Array | null };

/**
 * The image's bytes, or why there are none to send: read as an
 * attachment's file is (`checkPath`, `checkPasted`: an absolute path to a
 * regular file this user can read, links followed, never a folder), and
 * never past `customEmojiMaxBytes` (`readWhole`).
 */
export const readHandedEmojiImage = (
  image: HandedEmojiImage,
): Effect.Effect<Uint8Array | "too-large" | "unreadable"> =>
  Effect.gen(function* () {
    if (!("path" in image) && image.size > customEmojiMaxBytes) {
      return "too-large";
    }
    const checked =
      "path" in image
        ? yield* checkPath(image.path)
        : checkPasted(image.name, image.size, image.bytes);
    if (checked.kind !== "file") {
      return "unreadable";
    }
    if (checked.size > customEmojiMaxBytes || checked.source === null) {
      return "too-large";
    }
    return (yield* readWhole(checked.source, customEmojiMaxBytes)) ?? "unreadable";
  });
