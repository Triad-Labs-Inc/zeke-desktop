import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPageMedia } from "../editor-web/src/pageMedia.ts";
import type { EditorToNativeMessage } from "../src/lib/docEditorBridge.ts";

const pageA = "c0ffee00-1234-4abc-9def-0123456789ab";
const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAAAAAAA";

/** A UUID-shaped image id for the `index`th image. */
const imageIdOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const setup = () => {
  const sent: Array<EditorToNativeMessage> = [];
  const media = createPageMedia({ send: (message) => sent.push(message), canResolve: () => true });
  const asked = (type: EditorToNativeMessage["type"]) =>
    sent.filter((message) => message.type === type);
  return { media, sent, asked };
};

describe("the page's media from the screen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-13T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks again for a picture the screen could not give, once a little time has passed", () => {
    const { media, asked } = setup();
    const { pictureSrc } = media.readOnlyPreviews;
    expect(pictureSrc(pageA, "image")).toBeNull();
    expect(pictureSrc(pageA, "image")).toBeNull();
    expect(asked("pictureRequested")).toHaveLength(1);
    // A failed connection, or none: the page does not keep it as none for good.
    media.receive({ type: "picture", pageId: pageA, picture: "image", dataUrl: null });
    expect(pictureSrc(pageA, "image")).toBeNull();
    expect(asked("pictureRequested")).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(pictureSrc(pageA, "image")).toBeNull();
    expect(asked("pictureRequested")).toHaveLength(2);
    media.receive({ type: "picture", pageId: pageA, picture: "image", dataUrl: pngDataUrl });
    expect(pictureSrc(pageA, "image")).toBe(pngDataUrl);
    vi.advanceTimersByTime(60_000);
    expect(pictureSrc(pageA, "image")).toBe(pngDataUrl);
    expect(asked("pictureRequested")).toHaveLength(2);
  });

  it("draws an image the screen could not give as not loaded, and asks again later", () => {
    const { media, asked } = setup();
    const imageId = imageIdOf(1);
    expect(media.imageAdapter.imageSrc(imageId)).toBeNull();
    media.receive({ type: "image", imageId, dataUrl: null });
    expect(media.imageAdapter.imageSrc(imageId)).toBe("data:image/gif;base64,");
    expect(asked("imageRequested")).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    media.imageAdapter.imageSrc(imageId);
    expect(asked("imageRequested")).toHaveLength(2);
    // An image already drawn keeps its address when a later read fails.
    media.receive({ type: "image", imageId, dataUrl: pngDataUrl });
    media.receive({ type: "image", imageId, dataUrl: null });
    expect(media.imageAdapter.imageSrc(imageId)).toBe(pngDataUrl);
  });

  it("keeps a bounded number of images, forgetting the oldest nothing draws now", () => {
    const { media, asked } = setup();
    const { imageAdapter } = media;
    const drawn = imageIdOf(0);
    const stop = imageAdapter.subscribeImageSrc?.(drawn, () => undefined);
    imageAdapter.imageSrc(drawn);
    media.receive({ type: "image", imageId: drawn, dataUrl: pngDataUrl });
    for (let index = 1; index <= 100; index += 1) {
      const imageId = imageIdOf(index);
      imageAdapter.imageSrc(imageId);
      media.receive({ type: "image", imageId, dataUrl: pngDataUrl });
    }
    expect(asked("imageRequested")).toHaveLength(101);
    // The one on screen stays; the newest stay; the oldest are asked for again.
    expect(imageAdapter.imageSrc(drawn)).toBe(pngDataUrl);
    expect(imageAdapter.imageSrc(imageIdOf(100))).toBe(pngDataUrl);
    expect(imageAdapter.imageSrc(imageIdOf(1))).toBeNull();
    expect(asked("imageRequested")).toHaveLength(102);
    stop?.();
  });

  it("answers a preview the screen does not answer in time as still loading", async () => {
    const { media } = setup();
    const url = "https://fernhill.example/depot";
    const reading = media.readOnlyPreviews.readLinkPreview(url);
    vi.advanceTimersByTime(20_000);
    await expect(reading).resolves.toEqual({
      pageId: "",
      url,
      state: "loading",
      hasImage: false,
      hasIcon: false,
    });
  });
});
