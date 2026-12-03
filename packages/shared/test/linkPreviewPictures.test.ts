import { describe, expect, it } from "vitest";
import {
  isShownPictureSize,
  linkPreviewPictureMaxBytes,
  linkPreviewPictureUrl,
  readLinkPreviewPictureUrl,
} from "../src/linkPreviewPictures.ts";
import { linkPreviewIconMaxBytes, linkPreviewImageMaxBytes } from "../src/linkPreviewRules.ts";

const place = {
  accountId: "account_1",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  messageId: "30000000-0000-4000-8000-000000000001",
  position: 2,
  picture: "image",
} as const;

describe("link preview picture addresses", () => {
  it("are ids only, and read back exactly, a query ignored", () => {
    const address = linkPreviewPictureUrl(place);
    expect(address).toBe(
      "zeke-file://link-preview/account_1/00000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000001/2/image",
    );
    expect(readLinkPreviewPictureUrl(address)).toEqual(place);
    expect(readLinkPreviewPictureUrl(`${address}?attempt=3`)).toEqual(place);
    expect(readLinkPreviewPictureUrl(linkPreviewPictureUrl({ ...place, picture: "icon" }))).toEqual(
      { ...place, picture: "icon" },
    );
  });

  it("refuse anything else", () => {
    const address = linkPreviewPictureUrl(place);
    for (const other of [
      "not an address",
      address.replace("zeke-file:", "https:"),
      address.replace("link-preview", "slack-picture"),
      address.replace("/2/image", "/3/image"),
      address.replace("/2/image", "/-1/image"),
      address.replace("/2/image", "/02/image"),
      address.replace("/2/image", "/2.0/image"),
      address.replace("/2/image", "/2/video"),
      address.replace("/2/image", "/2/image/more"),
      address.replace("/2/image", "/image"),
      address.replace("account_1", "account 1"),
      address.replace("00000000-0000-4000-8000-000000000001", "general"),
      address.replace("30000000-0000-4000-8000-000000000001", "..%2F.."),
      address.replace("zeke-file://", "zeke-file://user@"),
      address.replace("link-preview/", "link-preview:80/"),
    ]) {
      expect(readLinkPreviewPictureUrl(other)).toBeUndefined();
    }
  });

  it("are bounded by the server's sizes and by what their header says", () => {
    expect(linkPreviewPictureMaxBytes("image")).toBe(linkPreviewImageMaxBytes);
    expect(linkPreviewPictureMaxBytes("icon")).toBe(linkPreviewIconMaxBytes);
    expect(isShownPictureSize("image", 2048, 2048)).toBe(true);
    expect(isShownPictureSize("image", 4096, 4096)).toBe(false);
    expect(isShownPictureSize("icon", 512, 512)).toBe(true);
    expect(isShownPictureSize("icon", 513, 16)).toBe(false);
  });
});
