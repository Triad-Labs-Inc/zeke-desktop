import { describe, expect, it } from "vitest";
import {
  messageFileUrl,
  previewSourceOf,
  readMessageFileUrl,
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
    expect(previewSourceOf({ kind: "png", size: 10_000_000, hasPreview: true })).toBe("preview");
    expect(
      previewSourceOf({ kind: "gif", size: wholeImageAsPreviewMaxSize, hasPreview: false }),
    ).toBe("image");
    expect(
      previewSourceOf({ kind: "jpeg", size: wholeImageAsPreviewMaxSize + 1, hasPreview: false }),
    ).toBe("none");
    expect(previewSourceOf({ kind: null, size: 10, hasPreview: true })).toBe("none");
  });
});
