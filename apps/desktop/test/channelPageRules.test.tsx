import { describe, expect, it } from "vitest";
import { channelPageRules } from "../src/renderer/lib/channelPageRules.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";

/** What the channel page offers (`lib/channelPageRules.ts`), run directly. */

const design: ChannelEntry = {
  id: "c-design",
  name: "design",
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: true,
  memberCount: 3,
  conversation: null,
};
const archivedAt = "2026-12-01T10:00:00.000Z";
const listed = { isListed: true };

describe("channelPageRules' archive choice", () => {
  it("offers Archive on an active channel and Unarchive on an archived one", () => {
    expect(channelPageRules("member", design, listed).archive).toBe("archive");
    expect(channelPageRules("member", { ...design, archivedAt }, listed).archive).toBe("unarchive");
  });

  it("holds Archive back while the channel has a Slack link, synced now or not", () => {
    const linked = { ...design, slack: { channelName: "design" } };
    expect(channelPageRules("member", linked, listed).archive).toBe("stop-sync-first");
    expect(
      channelPageRules(
        "member",
        { ...linked, slack: { channelName: "design", synced: false } },
        listed,
      ).archive,
    ).toBe("stop-sync-first");
    // Never a reason to someone who could not archive it anyway.
    expect(channelPageRules("member", { ...linked, isCreator: false }, listed).archive).toBeNull();
  });

  it("offers nothing in general", () => {
    expect(channelPageRules("owner", { ...design, isGeneral: true }, listed).archive).toBeNull();
  });
});

describe("channelPageRules in an archived channel", () => {
  it("lets nobody post or rename, and its people still leave", () => {
    const rules = channelPageRules("owner", { ...design, archivedAt }, listed);
    expect(rules.isArchived).toBe(true);
    expect(rules.canPost).toBe(false);
    expect(rules.renamable).toBeUndefined();
    expect(rules.leavable?.id).toBe(design.id);
  });
});
