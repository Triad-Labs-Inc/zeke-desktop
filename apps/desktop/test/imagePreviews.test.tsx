// @vitest-environment jsdom
import { mediaSourceMaxSize, previewSourceMaxSize } from "@zeke/shared/messageFileRules";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canDecodeForPreview,
  imageWork,
  mayDecodeForPreview,
  oneAtATime,
  pdfPreviewOf,
  previewAttempts,
  previewDecodeMaxPixels,
  previewLongestSide,
  previewOf,
  previewQueueHoldMillis,
  previewTimeLimitMillis,
  posterFrameSeconds,
  soundLengthOf,
  videoPosterOf,
} from "../src/renderer/lib/imagePreviews.ts";
import {
  claimPlayback,
  forgetPlaybackForTests,
  formatPlaybackTime,
  pausePlayback,
  playbackLine,
  playbackWords,
  playerDurationMillis,
} from "../src/renderer/lib/mediaPlayback.ts";
import { type PdfDocument, pdfWork } from "../src/renderer/lib/pdf.ts";

/** The preview the window makes of an attached image (`lib/imagePreviews.ts`). */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the encodings tried for a preview", () => {
  it("start at the preview's size, longest side 720, then lower the quality, then the size", () => {
    const attempts = previewAttempts(4032, 3024);
    expect(attempts[0]).toEqual({ width: previewLongestSide, height: 540, quality: 0.82 });
    expect(attempts[1]).toEqual({ width: 720, height: 540, quality: 0.7 });
    expect(attempts[3]).toEqual({ width: 540, height: 405, quality: 0.82 });
    // Each later one is never larger than the one before it.
    const areas = attempts.map((attempt) => attempt.width * attempt.height);
    expect(areas).toEqual(areas.toSorted((a, b) => b - a));
  });

  it("never enlarge a small image, and keep a tall one's longest side to 720", () => {
    expect(previewAttempts(200, 100)[0]).toEqual({ width: 200, height: 100, quality: 0.82 });
    expect(previewAttempts(1000, 4000)[0]).toEqual({ width: 180, height: 720, quality: 0.82 });
    expect(previewAttempts(10_000, 1)[0]).toEqual({ width: 720, height: 1, quality: 0.82 });
  });

  it("are none for a size no real image has", () => {
    expect(previewAttempts(0, 10)).toEqual([]);
    expect(previewAttempts(70_000, 10)).toEqual([]);
    expect(previewAttempts(10.5, 10)).toEqual([]);
  });
});

/** A document whose first page's drawing is `done`, recording what was asked of it. */
const documentDrawing = (done: Promise<"drawn" | "cancelled">) => {
  const asked: Array<string> = [];
  const canvases: Array<HTMLCanvasElement> = [];
  const document: PdfDocument = {
    pageCount: 4,
    pageSize: () => Promise.resolve({ width: 816, height: 1056 }),
    draw: (_page, canvas) => {
      canvases.push(canvas);
      canvas.width = 540;
      canvas.height = 720;
      return { done, cancel: () => void asked.push("cancel drawing") };
    },
    drawText: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
    release: () => undefined,
    close: () => Promise.resolve(void asked.push("close")),
  };
  return { document, asked, canvases };
};

describe("A PDF's preview at send time", () => {
  it("never opens a PDF too large to hold whole: no preview and no page count", async () => {
    const open = vi.spyOn(pdfWork, "open");
    const large = new Blob(["%PDF-"]);
    Object.defineProperty(large, "size", { value: mediaSourceMaxSize + 1 });
    const arrayBuffer = vi.spyOn(large, "arrayBuffer");
    expect(await pdfPreviewOf(large)).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("destroys the document and lets the canvas go when encoding throws", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext(): never {
          throw new Error("no canvas");
        }
      },
    );
    const { document, asked, canvases } = documentDrawing(Promise.resolve("drawn"));
    vi.spyOn(pdfWork, "open").mockReturnValue({
      document: Promise.resolve(document),
      cancel: () => undefined,
    });
    expect(await pdfPreviewOf(new Blob(["%PDF-"]))).toBeNull();
    expect(asked).toEqual(["close"]);
    expect([canvases[0]!.width, canvases[0]!.height]).toEqual([0, 0]);
  });
  it("cancels an open that passes the time limit", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn<() => void>();
    vi.spyOn(pdfWork, "open").mockReturnValue({ document: new Promise(() => {}), cancel });
    const late = pdfPreviewOf(new Blob(["%PDF-"]));
    await vi.advanceTimersByTimeAsync(previewTimeLimitMillis + 1);
    expect(await late).toBeNull();
    expect(cancel).toHaveBeenCalled();
    // The previews' queue is the whole window's: free it for the tests after.
    await vi.advanceTimersByTimeAsync(previewQueueHoldMillis);
  });

  it("stops a drawing that passes the time limit, destroys the document and lets the canvas go", async () => {
    vi.useFakeTimers();
    const { document, asked, canvases } = documentDrawing(new Promise(() => {}));
    vi.spyOn(pdfWork, "open").mockReturnValue({
      document: Promise.resolve(document),
      cancel: () => undefined,
    });
    const late = pdfPreviewOf(new Blob(["%PDF-"]));
    await vi.advanceTimersByTimeAsync(previewTimeLimitMillis + 1);
    expect(await late).toBeNull();
    expect(asked).toEqual(["cancel drawing"]);
    // The drawing never ends here, so the document waits for it: no bitmap is held meanwhile.
    expect(canvases).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(previewQueueHoldMillis);
  });
});

describe("making a preview", () => {
  it("is none when the image cannot be decoded", async () => {
    vi.spyOn(imageWork, "makePreview").mockRejectedValue(new Error("Not an image"));
    await expect(previewOf(new Blob(["x"]))).resolves.toBeNull();
  });

  it("is none when it takes too long, and the next waits for it a while, not for ever", async () => {
    vi.useFakeTimers();
    vi.spyOn(imageWork, "makePreview").mockReturnValueOnce(new Promise(() => undefined));
    const made = previewOf(new Blob(["x"]));
    await vi.advanceTimersByTimeAsync(previewTimeLimitMillis);
    await expect(made).resolves.toBeNull();
    const done = { bytes: new ArrayBuffer(1), width: 1, height: 1 };
    vi.mocked(imageWork.makePreview).mockResolvedValue(done);
    const next = previewOf(new Blob(["y"]));
    await vi.advanceTimersByTimeAsync(previewQueueHoldMillis);
    await expect(next).resolves.toBe(done);
  });

  it("decodes one image at a time, in order", async () => {
    const started: Array<string> = [];
    const finish = new Map<string, () => void>();
    vi.spyOn(imageWork, "makePreview").mockImplementation(async (image) => {
      const name = await image.text();
      started.push(name);
      await new Promise<void>((resolve) => finish.set(name, resolve));
      return { bytes: new ArrayBuffer(1), width: 1, height: 1 };
    });
    const previews = ["one", "two", "three"].map((name) => previewOf(new Blob([name])));
    await vi.waitFor(() => expect(started).toEqual(["one"]));
    finish.get("one")?.();
    await vi.waitFor(() => expect(started).toEqual(["one", "two"]));
    finish.get("two")?.();
    await vi.waitFor(() => expect(started).toEqual(["one", "two", "three"]));
    finish.get("three")?.();
    await Promise.all(previews);
  });
});

describe("a queue one at a time", () => {
  it("starts each task once the one before it ended, or once it held the queue long enough", async () => {
    vi.useFakeTimers();
    const run = oneAtATime(1000);
    const order: Array<string> = [];
    const stuck = run(() => {
      order.push("stuck");
      return { busy: new Promise(() => undefined), result: Promise.resolve("given up") };
    });
    const next = run(() => {
      order.push("next");
      return { busy: Promise.resolve(), result: Promise.resolve("done") };
    });
    await expect(stuck).resolves.toBe("given up");
    await vi.advanceTimersByTimeAsync(999);
    expect(order).toEqual(["stuck"]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe("done");
    expect(order).toEqual(["stuck", "next"]);
  });
});

/** The first bytes of a PNG whose header says `width` by `height`. */
const pngHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

describe("decoding an image for its preview", () => {
  it("is allowed only for a header that says a size, up to 50 megapixels and a side's limit", () => {
    expect(previewDecodeMaxPixels).toBe(50_000_000);
    expect(canDecodeForPreview({ width: 8000, height: 6000 })).toBe(true);
    expect(canDecodeForPreview({ width: 10_000, height: 5001 })).toBe(false);
    expect(canDecodeForPreview({ width: 70_000, height: 2 })).toBe(false);
    expect(canDecodeForPreview(null)).toBe(false);
  });

  it("reads only the header, and refuses a file past the size limit", async () => {
    await expect(mayDecodeForPreview(new Blob([pngHeader(4032, 3024)]))).resolves.toBe(true);
    await expect(mayDecodeForPreview(new Blob([pngHeader(30_000, 30_000)]))).resolves.toBe(false);
    const large = new Blob([pngHeader(100, 100), new Uint8Array(previewSourceMaxSize)]);
    await expect(mayDecodeForPreview(large)).resolves.toBe(false);
  });

  it("never decodes a picture whose header says more, nor one with no header", async () => {
    const decode = vi.fn<typeof createImageBitmap>();
    vi.stubGlobal("createImageBitmap", decode);
    await expect(imageWork.makePreview(new Blob([pngHeader(60_000, 60_000)]))).resolves.toBeNull();
    await expect(imageWork.makePreview(new Blob(["not an image"]))).resolves.toBeNull();
    expect(decode).not.toHaveBeenCalled();
  });

  it("decodes an allowed one turned as its orientation says", async () => {
    const decode = vi.fn<typeof createImageBitmap>().mockRejectedValue(new Error("No decoder"));
    vi.stubGlobal("createImageBitmap", decode);
    const image = new Blob([pngHeader(640, 480)]);
    await expect(imageWork.makePreview(image)).rejects.toThrow("No decoder");
    expect(decode).toHaveBeenCalledWith(image, { imageOrientation: "from-image" });
  });
});

describe("A sound's length", () => {
  it("is what its player read, and none when it fails or takes too long", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(imageWork, "readSoundLength").mockResolvedValueOnce(221_000);
      expect(await soundLengthOf(new Blob(["hum"]))).toBe(221_000);
      vi.spyOn(imageWork, "readSoundLength").mockRejectedValueOnce(new Error("no"));
      expect(await soundLengthOf(new Blob(["x"]))).toBeNull();
      const read = Promise.withResolvers<number>();
      vi.spyOn(imageWork, "readSoundLength").mockReturnValueOnce(read.promise);
      const late = soundLengthOf(new Blob(["y"]));
      await vi.advanceTimersByTimeAsync(previewTimeLimitMillis + 1);
      expect(await late).toBeNull();
      // Its read ends after all: the queue goes on.
      read.resolve(5_000);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("A video's poster and length", () => {
  it("takes the frame a second in, or a tenth of a shorter video", () => {
    expect(posterFrameSeconds(null)).toBe(0);
    expect(posterFrameSeconds(120)).toBe(1);
    expect(posterFrameSeconds(4)).toBeCloseTo(0.4);
  });

  it("reads a player's length in whole milliseconds, and none it cannot say", () => {
    expect(playerDurationMillis(12.3456)).toBe(12_346);
    expect(playerDurationMillis(0.0001)).toBe(1);
    expect(playerDurationMillis(Number.POSITIVE_INFINITY)).toBeNull();
    expect(playerDurationMillis(Number.NaN)).toBeNull();
    expect(playerDurationMillis(0)).toBeNull();
    expect(playerDurationMillis(8 * 24 * 60 * 60)).toBeNull();
  });

  it("reads a time as a player shows it, with hours past an hour and never below zero", () => {
    expect(formatPlaybackTime(42_900)).toBe("0:42");
    expect(formatPlaybackTime(724_000)).toBe("12:04");
    expect(formatPlaybackTime(3_724_000)).toBe("1:02:04");
    expect(formatPlaybackTime(-5)).toBe("0:00");
    expect(playbackLine(42_000, 124_000)).toBe("0:42 / 2:04");
    expect(playbackLine(42_000, null)).toBe("0:42");
    expect(playbackWords(42_000, 124_000)).toBe("0:42 of 2:04");
  });

  it("gives none when the player fails or takes too long", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(imageWork, "makeVideoPoster").mockReturnValueOnce(Promise.reject(new Error("no")));
      expect(await videoPosterOf(new Blob(["x"]))).toBeNull();
      vi.spyOn(imageWork, "makeVideoPoster").mockReturnValueOnce(new Promise(() => {}));
      const late = videoPosterOf(new Blob(["y"]));
      await vi.advanceTimersByTimeAsync(previewTimeLimitMillis + 1);
      expect(await late).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Playback across the window", () => {
  it("pauses the one player holding playback, and none once it let go", () => {
    forgetPlaybackForTests();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const paused = vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const player = document.createElement("audio");
    pausePlayback();
    expect(pause).not.toHaveBeenCalled();
    claimPlayback(player);
    pausePlayback();
    expect(pause.mock.contexts).toEqual([player]);
    paused.mockReturnValue(true);
    pausePlayback();
    expect(pause).toHaveBeenCalledTimes(1);
    forgetPlaybackForTests();
  });
});
