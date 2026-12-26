import "./board-preview.css";
import "@zeke/board-editor/styles.css";
import { drawClosedBoard } from "@zeke/board-editor";
import { boardBytesToBase64, studioBoardToYDoc } from "@zeke/doc-format/whiteboardFile";
import type { BoardPreviewRequest, DrawBoardPreview } from "../../studioBoardPreviewPage.ts";
import { StudioBoardCards } from "../lib/studioBoardCards.ts";

/** Draws a private whiteboard with the open board's own code (`studioBoardPreviewPage.ts`). */

const drawBoardPreview: DrawBoardPreview = async (requestJson) => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the main process, which checked the board
  const request = JSON.parse(requestJson) as BoardPreviewRequest;
  const pictures = new Map(Object.entries(request.pictures));
  const ydoc = studioBoardToYDoc(request.body);
  const cards = new StudioBoardCards(ydoc, (assetId) => {
    const address = pictures.get(assetId);
    return address === undefined
      ? Promise.reject(new Error("The picture is gone."))
      : Promise.resolve(address);
  });
  await cards.loadAll();
  const drawn = await drawClosedBoard({
    ydoc,
    cards,
    frameId: request.frameId,
    longestSide: request.longestSide,
    readPicture: (assetId) => Promise.resolve(pictures.get(assetId) ?? null),
    signal: new AbortController().signal,
  });
  if (drawn === null) return null;
  const { left, top, right, bottom } = drawn.bounds;
  return {
    pngBase64: boardBytesToBase64(new Uint8Array(await drawn.picture.arrayBuffer())),
    area: [left, top, right - left, bottom - top],
  };
};

Object.assign(window, { drawBoardPreview });
