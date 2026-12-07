import { maxImageSide } from "@zeke/shared/messageFileRules";
import { type MessageFileValues, shapeOf } from "./messageFiles.ts";

/**
 * The pure box sizes of a saved message's files, as `message-files.tsx` and
 * its tiles draw them. Every box is reserved before anything loads, so a row
 * never jumps.
 */

/** The largest box one picture of a message shows in. */
export const singleImageMax = { width: 360, height: 280 } as const;

/** The box of a picture whose size the server did not say. */
export const unknownImageBox = { width: 320, height: 200 } as const;

/**
 * One of several pictures of a message: its frame, cover-cropped. With its
 * card's border on each side, the card is 150 wide, so two still share a
 * row of the thread panel's column.
 */
export const imageTile = { width: 148, height: 110 } as const;

/** A picture's card's 1-pixel border, both sides together. */
export const imageCardBorder = 2;

/**
 * The footer under a picture's frame (its name and size, 12 on 16): 28
 * high, its 1-pixel border above included (the box is `border-box`).
 */
export const imageCaptionHeight = 28;

/** Whether `side` can be a real image's width or height: a whole number from 1 to `maxImageSide`. */
const isImageSide = (side: number) => Number.isInteger(side) && side >= 1 && side <= maxImageSide;

/** No side of a single picture's box is narrower than this, however thin the picture. */
const smallestSide = 40;

/**
 * The box a message's only picture shows in, from its size: its own shape
 * within {@link singleImageMax}, never larger than it is, so the row has
 * its height before the picture loads and nothing jumps; a picture of no
 * known size gets {@link unknownImageBox}. A very thin picture is
 * cropped to a box no side of which is under 40 pixels. The size is the
 * uploader's claim, never read from the bytes: whatever it says, the box
 * stays within {@link singleImageMax}, and a size that is not a real
 * image's (0, not a whole number, past `maxImageSide`) gets the unknown
 * box.
 */
export const singleImageBox = (
  width: number | null,
  height: number | null,
): { readonly width: number; readonly height: number } => {
  if (width === null || height === null || !isImageSide(width) || !isImageSide(height)) {
    return unknownImageBox;
  }
  const scale = Math.min(singleImageMax.width / width, singleImageMax.height / height, 1);
  return {
    width: Math.max(smallestSide, Math.round(width * scale)),
    height: Math.max(smallestSide, Math.round(height * scale)),
  };
};

/** The widest a message's only video shows, and one that shares a row. */
export const videoMaxWidth = { alone: 440, shared: 320 } as const;

/** The tallest a video's tile shows. */
export const videoMaxHeight = 280;

/** The line under a video's tile ("name · size"), 12 on 16. */
export const videoCaptionLineHeight = 16;

/**
 * The box a video's tile shows in, from the size its uploader's app read:
 * `maxWidth` wide (440 alone, 320 sharing a row) at its own shape, no
 * taller than {@link videoMaxHeight}, so a portrait video makes a narrower
 * tile and is never stretched. A video of no known size is 16 by 9. The
 * size is a claim: one that is not a real frame's gets 16 by 9 too. Its
 * 1-pixel border lies inside the box (`border-box`).
 */
export const videoBox = (
  width: number | null,
  height: number | null,
  maxWidth: number,
): { readonly width: number; readonly height: number } => {
  const known = width !== null && height !== null && isImageSide(width) && isImageSide(height);
  const [shapeWidth, shapeHeight] = known ? [width, height] : [16, 9];
  const tall = Math.round((maxWidth * shapeHeight) / shapeWidth);
  if (tall <= videoMaxHeight) {
    return { width: maxWidth, height: Math.max(smallestSide, tall) };
  }
  return {
    width: Math.max(smallestSide, Math.round((videoMaxHeight * shapeWidth) / shapeHeight)),
    height: videoMaxHeight,
  };
};

/** A PDF's tile's width: 260 alone, 240 sharing a row. */
export const pdfTileWidth = { alone: 260, shared: 240 } as const;

/** The top of a PDF's tile, where its first page shows: 180 high. */
export const pdfTileTopHeight = 180;

/**
 * The footer of a PDF's tile (its name, detail line and Open reader): 55
 * high, its 1-pixel border above included (the box is `border-box`).
 */
export const pdfTileFooterHeight = 55;

/**
 * A PDF's tile's whole height, whatever its page's shape: its border (1
 * above and 1 below, `border-box`), its top and its footer, which fill
 * it exactly.
 */
export const pdfTileHeight = 2 + pdfTileTopHeight + pdfTileFooterHeight;

/**
 * The box `file`'s frame takes among a message's tiles, a picture's card
 * and a video's caption excluded: its own box when it is the message's
 * only tile (a picture's {@link singleImageBox}, a video's {@link videoBox}
 * at 440, a PDF's 260 by {@link pdfTileHeight}), else a picture's
 * {@link imageTile}, a video's box at 320 or a PDF's 240 wide.
 */
export const tileBoxOf = (
  file: MessageFileValues,
  alone: boolean,
): { readonly width: number; readonly height: number } => {
  const shape = shapeOf(file);
  if (shape === "video") {
    return videoBox(file.width, file.height, alone ? videoMaxWidth.alone : videoMaxWidth.shared);
  }
  if (shape === "pdf") {
    return { width: alone ? pdfTileWidth.alone : pdfTileWidth.shared, height: pdfTileHeight };
  }
  return alone ? singleImageBox(file.width, file.height) : imageTile;
};
