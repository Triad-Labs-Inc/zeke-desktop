import type { StudioBoardBody } from "@zeke/shared/studioBoards";

/**
 * What the main process asks of `board-preview.html`, a hidden page that
 * draws a private whiteboard for an agent, and what the page answers. The
 * page has no preload and no network: everything it draws is in the request.
 */

export interface BoardPreviewRequest {
  readonly body: StudioBoardBody;
  /** The board's pictures as `data:` URLs, by asset id; one left out is drawn as gone. */
  readonly pictures: Readonly<Record<string, string>>;
  readonly frameId: string | null;
  readonly longestSide: number;
}

export interface BoardPreviewDrawing {
  readonly pngBase64: string;
  /** `[x, y, width, height]` in board units. */
  readonly area: readonly [number, number, number, number];
}

/** The page's one function: the request as JSON in, `null` for a board with nothing to draw. */
export type DrawBoardPreview = (requestJson: string) => Promise<BoardPreviewDrawing | null>;

export const boardPreviewPageName = "board-preview.html";
