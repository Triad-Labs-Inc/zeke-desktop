import type { Paint } from "./itemPainter.ts";

/**
 * While the zoom moves over many items, words this small on the screen,
 * which nobody could read yet, are lines of their length.
 */
const smallestInMotion = 10;

export const isRoughAt = ({ isRough, zoom }: Paint, size: number): boolean =>
  isRough && size * zoom < smallestInMotion;

/** Stands for `text` at the same place, in the context's own colour and alignment. */
export const drawRoughText = (
  context: CanvasRenderingContext2D,
  text: string,
  size: number,
  x: number,
  baseline: number,
): void => {
  const width = text.length * size * 0.5;
  const before = context.textAlign === "center" ? 0.5 : context.textAlign === "right" ? 1 : 0;
  const { globalAlpha } = context;
  context.globalAlpha = globalAlpha * 0.4;
  context.fillRect(x - width * before, baseline - size * 0.55, width, size * 0.45);
  context.globalAlpha = globalAlpha;
};
