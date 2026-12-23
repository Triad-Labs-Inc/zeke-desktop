import manropeLatin from "@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2?inline";
import type { BoardCardPicture } from "@zeke/board-editor";
import { drawSlidePicture, type SlidePart } from "@zeke/board-editor/slidePicture";
import type { DeckPicturesRequest, DeckZekeApi } from "../../deckIpc.ts";

/** A deck's slide drawn small for a whiteboard's card, its pictures asked of main one at a time. */
export const drawBoardSlide = (
  zeke: Pick<DeckZekeApi, "readDeckPictures">,
  place: Omit<DeckPicturesRequest, "imageIds">,
  part: SlidePart,
): Promise<BoardCardPicture> =>
  drawSlidePicture(part, {
    fontUrl: manropeLatin,
    readPicture: async (imageId) =>
      (await zeke.readDeckPictures({ ...place, imageIds: [imageId] }))[imageId],
  });
