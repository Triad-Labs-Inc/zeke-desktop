import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardCardPicture } from "../src/cards.ts";
import { drawnWidth, SharpPictures } from "../src/sharpPictures.ts";

const pictureOf = (): BoardCardPicture => ({ image: new Image(), width: 1_600, height: 900 });

const setUp = () => {
  const drawImage = vi.fn<(image: HTMLCanvasElement) => void>();
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- stands in for the browser's
  const context = { drawImage } as unknown as CanvasRenderingContext2D;
  let isAskedAgain = false;
  const pictures = new SharpPictures(() => {
    isAskedAgain = true;
  });
  /** Draws until nothing asks for more, or gives up; how often it drew, and the widths last shown. */
  const settle = (shown: ReadonlyArray<readonly [picture: BoardCardPicture, width: number]>) => {
    let drawings = 0;
    do {
      isAskedAgain = false;
      drawImage.mockClear();
      pictures.startDrawing();
      for (const [picture, width] of shown) {
        pictures.draw(context, picture, { left: 0, top: 0, right: width, bottom: 90 }, 1);
      }
      drawings += 1;
    } while (isAskedAgain && drawings < 20);
    return { drawings, widths: drawImage.mock.calls.map(([canvas]) => canvas.width) };
  };
  return { settle };
};

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- stands in for the browser's
    { drawImage: () => undefined } as unknown as null,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a slide on several cards", () => {
  it("is drawn for the largest of them, and leaves other slides their turn", () => {
    const { settle } = setUp();
    const [slide, other] = [pictureOf(), pictureOf()];
    const { drawings, widths } = settle([
      [slide, 200],
      [slide, 900],
      [other, 300],
    ]);
    expect(drawings).toBeLessThan(6);
    expect(widths).toEqual([drawnWidth(900), drawnWidth(900), drawnWidth(300)]);
  });

  it("is drawn smaller again once only a small one is left", () => {
    const { settle } = setUp();
    const slide = pictureOf();
    settle([
      [slide, 200],
      [slide, 900],
    ]);
    settle([[slide, 200]]);
    expect(settle([[slide, 200]]).widths).toEqual([drawnWidth(200)]);
  });
});
