import type { WhiteboardCard } from "@zeke/shared/whiteboard";
import type { BoardTheme } from "./boardTheme.ts";

/**
 * All the canvas knows of a card: what is drawn inside its outline, and
 * what a screen reader calls it. The document holds only ids; what they
 * show is each person's own to see, so it never comes from the board.
 */

export const drawCardContent = (
  context: CanvasRenderingContext2D,
  [, , width, height]: WhiteboardCard["box"],
  theme: BoardTheme,
): void => {
  context.fillStyle = theme.placeholder;
  const lines: ReadonlyArray<readonly [top: number, share: number]> = [
    [20, 0.45],
    [44, 0.85],
    [62, 0.7],
  ];
  for (const [top, share] of lines) {
    if (top + 10 > height - 12) break;
    context.beginPath();
    context.roundRect(16, top, Math.max(0, (width - 32) * share), 8, 4);
    context.fill();
  }
};

export const cardLabel = (_card: WhiteboardCard): string => "Card";
