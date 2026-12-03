import { describe, expect, it } from "vitest";
import {
  messageFileUrl,
  previewSourceOf,
  messageMediaUrl,
  readMessageFileUrl,
  readMessageMediaUrl,
  wholeImageAsPreviewMaxPixels,
  wholeImageAsPreviewMaxSize,
} from "../src/messageFileUrls.ts";

const place = {
  accountId: "ada_Account-1",
  workspaceId: "6f1c1a52-6d1f-4a59-9b0e-111111111111",
  channelId: "6f1c1a52-6d1f-4a59-9b0e-222222222222",
  messageId: "6f1c1a52-6d1f-4a59-9b0e-333333333333",
  fileId: "6f1c1a52-6d1f-4a59-9b0e-444444444444",
};

describe("message file addresses", () => {
  it("names only ids, and reads back what it wrote", () => {
    const preview = messageFileUrl(place, "preview");
    expect(preview).toBe(
      `zeke-file://preview/${place.accountId}/${place.workspaceId}/${place.channelId}/${place.messageId}/${place.fileId}`,
    );
    expect(readMessageFileUrl(preview)).toEqual({ rendition: "preview", place });
    expect(readMessageFileUrl(messageFileUrl(place, "image"))).toEqual({
      rendition: "image",
      place,
    });
  });

  it("ignores what follows the path, such as the window's attempt", () => {
    expect(readMessageFileUrl(`${messageFileUrl(place, "image")}?attempt=3#x`)).toEqual({
      rendition: "image",
      place,
    });
  });

  it("refuses anything else", () => {
    const good = messageFileUrl(place, "preview");
    for (const address of [
      "",
      "not an address",
      good.replace("zeke-file:", "https:"),
      good.replace("//preview/", "//thumbnail/"),
      good.replace("//preview/", "//user@preview/"),
      good.replace("//preview/", "//preview:80/"),
      `${good}/extra`,
      good.replace(`/${place.fileId}`, ""),
      good.replace(place.fileId, "../../etc"),
      good.replace(place.fileId, "%2e%2e"),
      good.replace(place.messageId, "not-a-uuid"),
      good.replace(place.accountId, "ada%2Fgrace"),
      good.replace(place.accountId, "x".repeat(129)),
    ]) {
      expect(readMessageFileUrl(address)).toBeUndefined();
    }
  });

  it("shows a preview when there is one, a small image whole, and nothing else", () => {
    const sized = { width: 640, height: 480 };
    expect(previewSourceOf({ kind: "png", size: 10_000_000, hasPreview: true, ...sized })).toBe(
      "preview",
    );
    expect(
      previewSourceOf({
        kind: "gif",
        size: wholeImageAsPreviewMaxSize,
        hasPreview: false,
        ...sized,
      }),
    ).toBe("image");
    expect(
      previewSourceOf({ kind: "gif", size: 100, hasPreview: false, width: null, height: null }),
    ).toBe("image");
    expect(
      previewSourceOf({
        kind: "jpeg",
        size: wholeImageAsPreviewMaxSize + 1,
        hasPreview: false,
        ...sized,
      }),
    ).toBe("none");
    expect(previewSourceOf({ kind: null, size: 10, hasPreview: true, ...sized })).toBe("none");
  });

  it("never shows whole in a tile a small image whose size is said past 4 megapixels", () => {
    expect(wholeImageAsPreviewMaxPixels).toBe(4 * 1024 * 1024);
    const small = { kind: "png" as const, size: 1000, hasPreview: false };
    expect(previewSourceOf({ ...small, width: 2048, height: 2048 })).toBe("image");
    expect(previewSourceOf({ ...small, width: 2049, height: 2048 })).toBe("none");
  });
});

describe("A video's or a sound's address", () => {
  const mediaPlace = {
    accountId: "acct_1",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    channelId: "22222222-2222-4222-8222-222222222222",
    messageId: "33333333-3333-4333-8333-333333333333",
    fileId: "44444444-4444-4444-8444-444444444444",
  };

  it("reads back as a place, apart from the renditions", () => {
    const address = messageMediaUrl(mediaPlace);
    expect(address.startsWith("zeke-file://media/")).toBe(true);
    expect(readMessageMediaUrl(address)).toEqual(mediaPlace);
    expect(readMessageMediaUrl(`${address}?attempt=2`)).toEqual(mediaPlace);
    expect(readMessageFileUrl(address)).toBeUndefined();
    expect(readMessageMediaUrl(messageFileUrl(mediaPlace, "image"))).toBeUndefined();
    expect(readMessageMediaUrl(`${address}/extra`)).toBeUndefined();
  });

  it("gives a video's and a PDF's preview, never a sound's", () => {
    const file = { kind: null, size: 10, width: null, height: null, hasPreview: true };
    expect(previewSourceOf({ ...file, media: { kind: "mp4" } })).toBe("preview");
    expect(previewSourceOf({ ...file, media: { kind: "pdf" } })).toBe("preview");
    expect(previewSourceOf({ ...file, media: { kind: "mp3" } })).toBe("none");
    expect(previewSourceOf({ ...file, media: { kind: "later" } })).toBe("none");
    expect(previewSourceOf({ ...file, hasPreview: false, media: { kind: "mp4" } })).toBe("none");
  });
});
