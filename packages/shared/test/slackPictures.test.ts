import { describe, expect, it } from "vitest";
import { readSlackPictureUrl, slackPictureUrl } from "../src/slackPictures.ts";

const place = {
  accountId: "account_1",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  slackPersonId: "00000000-0000-4000-8000-000000000002",
};

describe("Slack pictures' addresses", () => {
  it("reads back what it wrote, ignoring what follows the path", () => {
    expect(readSlackPictureUrl(slackPictureUrl(place))).toEqual(place);
    expect(readSlackPictureUrl(`${slackPictureUrl(place)}?attempt=2`)).toEqual(place);
  });

  it("reads nothing else", () => {
    const good = slackPictureUrl(place);
    for (const address of [
      good.replace("zeke-file:", "https:"),
      good.replace("slack-picture", "preview"),
      good.replace(place.slackPersonId, "not-an-id"),
      good.replace(place.accountId, "an account"),
      `${good}/extra`,
      good.replace(`/${place.slackPersonId}`, ""),
      "zeke-file://user@slack-picture/a/b/c",
      "not an address",
    ]) {
      expect(readSlackPictureUrl(address)).toBeUndefined();
    }
  });
});
