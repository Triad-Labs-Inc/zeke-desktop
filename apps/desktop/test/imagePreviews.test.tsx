// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  imageWork,
  previewAttempts,
  previewLongestSide,
  previewOf,
  previewTimeLimitMillis,
} from "../src/renderer/lib/imagePreviews.ts";

/** The preview the window makes of an attached image (`lib/imagePreviews.ts`). */

afterEach(() => {
  vi.restoreAllMocks();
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

describe("making a preview", () => {
  it("is none when the image cannot be decoded", async () => {
    vi.spyOn(imageWork, "makePreview").mockRejectedValue(new Error("Not an image"));
    await expect(previewOf(new Blob(["x"]))).resolves.toBeNull();
  });

  it("is none when it takes too long", async () => {
    vi.useFakeTimers();
    vi.spyOn(imageWork, "makePreview").mockReturnValue(new Promise(() => undefined));
    const made = previewOf(new Blob(["x"]));
    await vi.advanceTimersByTimeAsync(previewTimeLimitMillis);
    await expect(made).resolves.toBeNull();
  });
});
