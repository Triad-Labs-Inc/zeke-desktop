import { describe, expect, it } from "vitest";
import { customEmojiPictureUrl, readCustomEmojiPictureUrl } from "../src/customEmojiPictures.ts";

const place = {
  accountId: "adaUserId00000000000000000000a",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  emojiId: "00000000-0000-4000-9000-000000000001",
};

describe("A custom emoji's address in the app's scheme", () => {
  it("is ids only, and reads back exactly", () => {
    const address = customEmojiPictureUrl(place);
    expect(address).toBe(
      `zeke-file://custom-emoji/${place.accountId}/${place.workspaceId}/${place.emojiId}`,
    );
    expect(readCustomEmojiPictureUrl(address)).toEqual(place);
    // Anything after the path is ignored.
    expect(readCustomEmojiPictureUrl(`${address}?attempt=2`)).toEqual(place);
  });

  it("refuses anything else", () => {
    const address = customEmojiPictureUrl(place);
    for (const other of [
      address.replace("zeke-file:", "https:"),
      address.replace("custom-emoji", "slack-picture"),
      address.replace("zeke-file://", "zeke-file://user@"),
      address.replace("custom-emoji", "custom-emoji:8080"),
      `${address}/extra`,
      address.replace(place.emojiId, "not-a-uuid"),
      address.replace(place.workspaceId, "../.."),
      address.replace(place.accountId, "ada%2Fx"),
      "not a url",
    ]) {
      expect(readCustomEmojiPictureUrl(other)).toBeUndefined();
    }
  });
});
