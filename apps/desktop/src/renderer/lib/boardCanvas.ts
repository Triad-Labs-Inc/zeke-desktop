import { useEffect, useState } from "react";

type BoardCanvasModule = typeof import("../components/whiteboard-canvas.tsx");

let canvas: Promise<BoardCanvasModule> | null = null;

/** The canvas, its styles and its handwriting font: loaded when the first whiteboard opens. */
const loadBoardCanvas = (): Promise<BoardCanvasModule> => {
  canvas ??= import("../components/whiteboard-canvas.tsx").catch((error: unknown) => {
    // Tried again by the next page.
    canvas = null;
    throw error;
  });
  return canvas;
};

/** The canvas once it has loaded, `null` until then, or `"failed"`. */
export function useBoardCanvas(): BoardCanvasModule | "failed" | null {
  const [loaded, setLoaded] = useState<BoardCanvasModule | "failed" | null>(null);
  useEffect(() => {
    let active = true;
    loadBoardCanvas().then(
      (module) => {
        if (active) setLoaded(module);
      },
      (error: unknown) => {
        console.error("Could not load the whiteboard's canvas", error);
        if (active) setLoaded("failed");
      },
    );
    return () => {
      active = false;
    };
  }, []);
  return loaded;
}
