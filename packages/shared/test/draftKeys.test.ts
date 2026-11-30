import { describe, expect, it } from "vitest";
import { draftKeyOf } from "../src/draftKeys.ts";

/** The one key of a message box's draft (`draftKeys.ts`), for the main process and the window. */

const place = {
  accountId: "adaUserId0000000000000000000000a",
  workspaceId: "10000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  parentMessageId: null,
};

describe("a draft's key", () => {
  it("names a channel's box by its three values, and a thread's box by its parent too", () => {
    const channelKey = `${place.accountId} ${place.workspaceId} ${place.channelId}`;
    expect(draftKeyOf(place)).toBe(channelKey);
    const parentMessageId = "30000000-0000-4000-8000-000000000001";
    expect(draftKeyOf({ ...place, parentMessageId })).toBe(`${channelKey} ${parentMessageId}`);
  });
});
