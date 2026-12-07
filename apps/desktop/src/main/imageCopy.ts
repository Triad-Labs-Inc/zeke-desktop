import { Option, Schema } from "effect";

const decodePoint = Schema.decodeUnknownOption(
  Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
);

/**
 * Where `webContents.copyImageAt` copies for the window's `copyImageAt`:
 * the point it sent, in CSS pixels, in the page's own pixels at its zoom
 * (`zoomFactor`, which the app menu's zoom changes). `null` for anything
 * but two finite numbers on the page; the window is not trusted, and the
 * worst a wrong point does is copy another image of its own page.
 */
export const imageCopyPoint = (
  input: unknown,
  zoomFactor: number,
): { readonly x: number; readonly y: number } | null => {
  const point = decodePoint(input);
  if (Option.isNone(point) || point.value.x < 0 || point.value.y < 0) {
    return null;
  }
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  return { x: Math.round(point.value.x * zoom), y: Math.round(point.value.y * zoom) };
};
